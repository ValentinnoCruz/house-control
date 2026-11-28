#!/usr/bin/env python3
"""
Local Zero-Cloud AI Object Detector (YOLOv8n ONNX) & 8x6 Detection Zone Filter
for House Control Security Cameras.

Protocol: line-delimited JSON on stdin -> line-delimited JSON on stdout.
Loads yolov8n.onnx once at startup; processes triggered frames in ~30-60 ms on CPU.
"""

import json
import os
import sys
import time
import cv2
import numpy as np
import onnxruntime as ort

COCO_NAMES = {
    0: "person",
    1: "bicycle",
    2: "car",
    3: "motorcycle",
    5: "bus",
    7: "truck",
    14: "bird",
    15: "cat",
    16: "dog",
    17: "horse",
    18: "sheep",
    19: "cow",
}

CATEGORY_MAP = {
    0: "person",
    1: "vehicle",
    2: "vehicle",
    3: "vehicle",
    5: "vehicle",
    7: "vehicle",
    14: "pet",
    15: "pet",
    16: "pet",
    17: "pet",
    18: "pet",
    19: "pet",
}

CATEGORY_COLORS_BGR = {
    "person": (129, 185, 16),   # Emerald green
    "vehicle": (246, 130, 59),  # Blue
    "pet": (11, 158, 245),      # Amber
}

CONF_THRESH = {"high": 0.28, "medium": 0.40, "low": 0.55}
MOTION_THRESH = {"high": 0.008, "medium": 0.018, "low": 0.035}


def letterbox(img, new_shape=640):
    h, w = img.shape[:2]
    r = min(new_shape / h, new_shape / w)
    nw, nh = int(round(w * r)), int(round(h * r))
    dw, dh = (new_shape - nw) / 2.0, (new_shape - nh) / 2.0
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    top, bottom = int(round(dh - 0.1)), int(round(dh + 0.1))
    left, right = int(round(dw - 0.1)), int(round(dw + 0.1))
    padded = cv2.copyMakeBorder(resized, top, bottom, left, right, cv2.BORDER_CONSTANT, value=(114, 114, 114))
    return padded, r, (left, top)


def nms(boxes, scores, iou_thresh=0.45):
    if len(boxes) == 0:
        return []
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        if order.size == 1:
            break
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        iou = inter / np.maximum(1e-6, areas[i] + areas[order[1:]] - inter)
        order = order[1:][iou <= iou_thresh]
    return keep


def box_in_zones(nx1, ny1, nx2, ny2, zones):
    if not zones or len(zones) != 48:
        return True
    if all(zones):
        return True
    if not any(zones):
        return False
    c1 = max(0, min(7, int(nx1 * 8)))
    c2 = max(0, min(7, int(nx2 * 8 - 1e-6)))
    r1 = max(0, min(5, int(ny1 * 6)))
    r2 = max(0, min(5, int(ny2 * 6 - 1e-6)))
    for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
            if zones[r * 8 + c]:
                return True
    return False


def compute_zone_motion_ratio(img, prev_path, zones):
    if zones and len(zones) == 48 and not any(zones):
        return 0.0
    if not prev_path or not os.path.exists(prev_path):
        return 0.05  # No prior baseline frame -> allow first motion trigger
    prev = cv2.imread(prev_path)
    if prev is None:
        return 0.05
    g1 = cv2.GaussianBlur(cv2.cvtColor(cv2.resize(prev, (160, 96)), cv2.COLOR_BGR2GRAY), (5, 5), 0)
    g2 = cv2.GaussianBlur(cv2.cvtColor(cv2.resize(img, (160, 96)), cv2.COLOR_BGR2GRAY), (5, 5), 0)
    diff = cv2.absdiff(g1, g2)
    _, mask = cv2.threshold(diff, 22, 255, cv2.THRESH_BINARY)

    if zones and len(zones) == 48:
        zmask = np.zeros((96, 160), dtype=np.uint8)
        for idx, active in enumerate(zones):
            if active:
                r, c = divmod(idx, 8)
                zmask[r * 16:(r + 1) * 16, c * 20:(c + 1) * 20] = 255
        active_px = int(np.count_nonzero(zmask))
        if active_px == 0:
            return 0.0
        changed_px = int(np.count_nonzero(cv2.bitwise_and(mask, zmask)))
        return round(changed_px / active_px, 4)

    return round(int(np.count_nonzero(mask)) / (160.0 * 96.0), 4)


def annotate_image(img, detections, out_path):
    canvas = img.copy()
    h, w = canvas.shape[:2]
    for det in detections:
        nx1, ny1, nx2, ny2 = det["box"]
        x1, y1, x2, y2 = int(nx1 * w), int(ny1 * h), int(nx2 * w), int(ny2 * h)
        color = CATEGORY_COLORS_BGR.get(det["category"], (246, 130, 59))
        cv2.rectangle(canvas, (x1, y1), (x2, y2), color, max(2, w // 480))
        text = f"{det['label'].capitalize()} {int(round(det['confidence'] * 100))}%"
        font = cv2.FONT_HERSHEY_SIMPLEX
        scale = max(0.5, w / 1600.0)
        thick = max(1, int(round(scale * 2)))
        (tw, th), _ = cv2.getTextSize(text, font, scale, thick)
        ty = max(th + 8, y1)
        cv2.rectangle(canvas, (x1, ty - th - 8), (x1 + tw + 10, ty), color, -1)
        cv2.putText(canvas, text, (x1 + 5, ty - 4), font, scale, (255, 255, 255), thick, cv2.LINE_AA)
    cv2.imwrite(out_path, canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 88])


def main():
    if len(sys.argv) < 2 or not os.path.exists(sys.argv[1]):
        print(json.dumps({"ready": False, "error": "Missing ONNX model path"}), flush=True)
        sys.exit(1)

    model_path = sys.argv[1]
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
    in_name = sess.get_inputs()[0].name
    print(json.dumps({"ready": True, "model": os.path.basename(model_path)}), flush=True)

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        t0 = time.perf_counter()
        req_id = ""
        try:
            req = json.loads(line)
            req_id = req.get("id", "")
            img_path = req.get("imagePath", "")
            prev_path = req.get("prevImagePath", "")
            out_path = req.get("outAnnotatedPath", "")
            zones = req.get("zones") or [True] * 48
            sens = str(req.get("sensitivity") or "medium").lower()
            detect_types = req.get("detectTypes") or {"person": True, "vehicle": True, "pet": True, "motion": True}

            img = cv2.imread(img_path)
            if img is None:
                raise ValueError(f"Could not read image {img_path}")

            h, w = img.shape[:2]
            padded, ratio, (pad_x, pad_y) = letterbox(img, 640)
            rgb = cv2.cvtColor(padded, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            blob = np.transpose(rgb, (2, 0, 1))[None, ...]

            pred = sess.run(None, {in_name: blob})[0][0]  # (84, 8400)
            pred = pred.T  # (8400, 84)
            cls_scores = pred[:, 4:]
            cls_ids = np.argmax(cls_scores, axis=1)
            confs = cls_scores[np.arange(pred.shape[0]), cls_ids]

            c_thresh = CONF_THRESH.get(sens, 0.40)
            keep_mask = confs >= c_thresh
            boxes_xywh = pred[keep_mask, :4]
            cls_ids = cls_ids[keep_mask]
            confs = confs[keep_mask]

            raw_boxes = []
            raw_scores = []
            raw_meta = []
            for box, cid, sc in zip(boxes_xywh, cls_ids, confs):
                cid = int(cid)
                if cid not in CATEGORY_MAP:
                    continue
                cat = CATEGORY_MAP[cid]
                if not detect_types.get(cat, False):
                    continue
                cx, cy, bw, bh = box
                x1 = (cx - bw / 2.0 - pad_x) / ratio
                y1 = (cy - bh / 2.0 - pad_y) / ratio
                x2 = (cx + bw / 2.0 - pad_x) / ratio
                y2 = (cy + bh / 2.0 - pad_y) / ratio
                nx1 = max(0.0, min(1.0, x1 / w))
                ny1 = max(0.0, min(1.0, y1 / h))
                nx2 = max(0.0, min(1.0, x2 / w))
                ny2 = max(0.0, min(1.0, y2 / h))
                if nx2 - nx1 < 0.015 or ny2 - ny1 < 0.015:
                    continue
                if not box_in_zones(nx1, ny1, nx2, ny2, zones):
                    continue
                raw_boxes.append([nx1, ny1, nx2, ny2])
                raw_scores.append(float(sc))
                raw_meta.append((cat, COCO_NAMES.get(cid, cat)))

            detections = []
            if raw_boxes:
                keep_idx = nms(np.array(raw_boxes, dtype=np.float32), np.array(raw_scores, dtype=np.float32), 0.45)
                for i in keep_idx[:10]:
                    cat, lbl = raw_meta[i]
                    detections.append({
                        "category": cat,
                        "label": lbl,
                        "confidence": round(raw_scores[i], 3),
                        "box": [round(v, 4) for v in raw_boxes[i]],
                    })

            zone_motion = compute_zone_motion_ratio(img, prev_path, zones)
            m_thresh = MOTION_THRESH.get(sens, 0.018)
            allow_motion = bool(detect_types.get("motion", True))

            triggered = False
            primary = "none"
            summary = "No matching objects in active zone"
            if detections:
                # Prioritize person > pet > vehicle
                prio = {"person": 0, "pet": 1, "vehicle": 2}
                detections.sort(key=lambda d: (prio.get(d["category"], 9), -d["confidence"]))
                top = detections[0]
                triggered = True
                primary = top["category"]
                pct = int(round(top["confidence"] * 100))
                summary = f"{top['label'].capitalize()} detected ({pct}%)"
                if out_path:
                    annotate_image(img, detections, out_path)
            elif allow_motion and zone_motion >= m_thresh:
                triggered = True
                primary = "motion"
                summary = f"Motion detected in zone ({round(zone_motion * 100, 1)}%)"

            print(json.dumps({
                "id": req_id,
                "triggered": triggered,
                "primaryLabel": primary,
                "summary": summary,
                "detections": detections,
                "zoneMotionRatio": zone_motion,
                "ms": int(round((time.perf_counter() - t0) * 1000)),
            }), flush=True)
        except Exception as exc:
            print(json.dumps({
                "id": req_id,
                "error": str(exc),
                "triggered": True,
                "primaryLabel": "motion",
                "summary": "Motion detected",
                "detections": [],
                "ms": int(round((time.perf_counter() - t0) * 1000)),
            }), flush=True)


if __name__ == "__main__":
    main()
