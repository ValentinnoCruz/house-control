# Integrating House Control Cameras & Lights with Kin and Home Hub

House Control (`server/index.mjs` on port `5200`) exposes CORS + Private Network Access enabled REST/SSE endpoints and a frameless theme-matched embed view so both **Kin** (`https://kin.valentinnocruz.workers.dev`) and **Home Hub** (`V:\GitHub Repos\home-hub`) can display live security cameras, motion alerts, and real Govee lights with zero duplicate backend work.

---

## 1. Ready-to-Use Endpoints (Always On at Port `5200`)

| Purpose | URL (LAN Example) |
| :--- | :--- |
| **Full Security Cameras App** | `http://192.168.4.36:5200/?mode=cameras` |
| **Frameless Live Embed (Home Hub Midnight)** | `http://192.168.4.36:5200/?mode=cameras&embed=1&theme=midnight&cols=2` |
| **Frameless Live Embed (Home Hub Lilac / Rose)** | `http://192.168.4.36:5200/?mode=cameras&embed=1&theme=lilac` (`&theme=rose`) |
| **Frameless Live Embed (Kin Light / Dark)** | `https://<your-tunnel-or-tailscale>/?mode=cameras&embed=1&theme=kin-light` (`&theme=kin-dark`) |
| **Single Camera Embed Tile** | `http://192.168.4.36:5200/?mode=cameras&embed=1&cam=desk_w150&theme=midnight` |
| **Dashboard Summary JSON** | `GET /api/v1/integration/summary` |
| **Self-Describing Manifest JSON** | `GET /api/v1/integration/manifest` |
| **Real-Time SSE Alerts Stream** | `GET /api/events` (`fn: "cameraAlert"` / `"camerasUpdate"`) |
| **Real Lights JSON + Control (for Home Hub)** | `GET/POST /api/v1/integration/lights` |

### Security for External / HTTPS Access (Kin)
When exposing House Control over **Tailscale HTTPS** or a **Cloudflare Tunnel** so Kin (`https://kin.valentinnocruz.workers.dev`) can reach it on cellular:
1. Open **House Control → Cameras → Manage → Kin & Home Hub Integration**.
2. Paste your HTTPS tunnel base URL (`https://...`), enable **Require `X-House-Token` / `?token=` for external connections**, and copy the generated token.
3. Pass `X-House-Token: <token>` on API fetches or `?token=<token>` on iframe embed URLs.

---

## 2. Drop-In Integration for **Home Hub** (`V:\GitHub Repos\home-hub`)

### A. Add "Cameras" to `src/config/apps.ts` (`BUILT_IN_APPS`)
```ts
{ id: 'cameras', name: 'Cameras', url: 'http://192.168.4.36:5200/?mode=cameras', icon: 'lights' },
```
*(You can also point `lights` to `http://192.168.4.36:5200/` so it works from the Surface Pro 7 over LAN without needing Vite dev server!)*

### B. Live Camera GridStack Widget (`src/widgets/cameras/cameras.ts`)
Matches Home Hub's exact `WidgetDef` interface (`src/widgets/types.ts`) and theme attribute (`document.documentElement.dataset.theme`):
```ts
import type { WidgetDef } from '../types';
import { widgetRoot } from '../types';

const HOUSE_BASE = 'http://192.168.4.36:5200';

function mapHubTheme(): string {
  const t = document.documentElement.dataset.theme || 'midnight';
  if (t.startsWith('lilac')) return t.includes('dark') ? 'midnight' : 'lilac';
  if (t.startsWith('rose')) return t.includes('dark') ? 'midnight' : 'rose';
  return 'midnight';
}

export const camerasWidget: WidgetDef = {
  id: 'cameras' as any,
  label: 'Cameras',
  minBoxes: [{ w: 320, h: 220 }],
  create() {
    const root = widgetRoot('cameras' as any, 'Cameras');
    const frame = document.createElement('iframe');
    frame.src = `${HOUSE_BASE}/?mode=cameras&embed=1&theme=${mapHubTheme()}&cols=2`;
    frame.style.cssText = 'width:100%;height:100%;border:0;border-radius:inherit;display:block;';
    frame.allow = 'autoplay; fullscreen; microphone';
    root.append(frame);

    const onMsg = (ev: MessageEvent) => {
      if (ev.data?.source !== 'house-control-cameras') return;
      if (ev.data.type === 'open-full') {
        location.href = `${HOUSE_BASE}/?mode=cameras&cam=${encodeURIComponent(ev.data.cameraId || '')}`;
      }
    };
    window.addEventListener('message', onMsg);
    return {
      root,
      destroy() { window.removeEventListener('message', onMsg); },
    };
  },
};
```

---

## 3. Drop-In Integration for **Kin** (`V:\GitHub Repos\CC Calendar` — React 19 + Tailwind 4)

Drop this component straight into Kin's dashboard (`components/cameras-card.tsx`) and configure `NEXT_PUBLIC_HOUSE_CAMERAS_URL` + optional `NEXT_PUBLIC_HOUSE_CAMERAS_TOKEN`:

```tsx
'use client';

import { useEffect, useState } from 'react';

interface CameraSummary {
  onlineCount: number;
  totalCount: number;
  recordingCount: number;
  armed: boolean;
  unreadEvents: number;
  cameras: Array<{ id: string; name: string; room: string; online: boolean; recording: boolean }>;
}

export function KinCamerasCard({
  baseUrl,
  token = '',
  theme = 'kin-light',
}: {
  baseUrl: string;
  token?: string;
  theme?: 'kin-light' | 'kin-dark';
}) {
  const [summary, setSummary] = useState<CameraSummary | null>(null);
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const tokQ = token ? `&token=${encodeURIComponent(token)}` : '';

  useEffect(() => {
    const load = () =>
      fetch(`${cleanBase}/api/v1/integration/summary${token ? `?token=${encodeURIComponent(token)}` : ''}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setSummary(d))
        .catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [cleanBase, token]);

  return (
    <section className="rounded-2xl border bg-card text-card-foreground shadow-sm overflow-hidden flex flex-col">
      <div className="flex items-center justify-between px-4 py-3 border-b">
        <div className="flex items-center gap-2">
          <span className={`size-2.5 rounded-full ${summary?.onlineCount ? 'bg-emerald-500' : 'bg-slate-400'}`} />
          <h3 className="font-semibold text-sm">Home Cameras</h3>
          {summary && (
            <span className="text-xs text-muted-foreground">
              {summary.onlineCount}/{summary.totalCount} online{summary.recordingCount ? ` · ${summary.recordingCount} REC` : ''}
            </span>
          )}
        </div>
        <a
          href={`${cleanBase}/?mode=cameras${tokQ}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs font-medium text-primary hover:underline"
        >
          Open Full NVR ↗
        </a>
      </div>
      <iframe
        src={`${cleanBase}/?mode=cameras&embed=1&theme=${theme}&cols=2${tokQ}`}
        className="w-full h-[280px] border-0"
        allow="autoplay; fullscreen; microphone"
        title="House Control Live Cameras"
      />
    </section>
  );
}
```
