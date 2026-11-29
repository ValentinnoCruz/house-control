import {
  createElement, Power, Sun, Sofa, Film, Moon, DoorOpen, LampCeiling, LampFloor, LampDesk, Lightbulb,
  Snowflake, Flame, Droplets, Fan, Wind, Leaf, ChevronDown, ChevronLeft, Plus, Minus, Thermometer,
  SlidersHorizontal, Check, House, Settings2, AirVent, Sparkles, FolderOpen, Plug, Lamp, SunDim, SunMedium,
  Tv, BedDouble, Palette, RefreshCw, X,
  ShieldCheck, Link2, Copy, MessageSquareText, BookOpen, Terminal, RotateCcw, Globe, Laptop, Clock, Box, Download,
  Undo2, Redo2, Activity, KeyRound, ArrowUpRight, Camera, Square,
  HouseWifi, Smartphone, Radar, CircleCheck, CircleAlert, ChevronRight, Unlink, LoaderCircle, Router,
  Lock, Unlock, Eye, EyeOff, Maximize2, Minimize2, ZoomIn, ZoomOut, Move,
  Star, Calendar, QrCode, History, Layers, Bookmark, Trash2, Play,
  Mic, Volume2, VolumeX, Monitor, Zap, Footprints, CloudRain, Search, Image, Timer, Plane,
  Ruler, AlarmClock, Compass, Battery, BatteryCharging, ChevronUp,
  Video, VideoOff, Bell, BellOff, Megaphone, LayoutGrid, LayoutDashboard, Pause, SkipBack, SkipForward,
  Wifi, HardDrive, CheckCheck, Radio, FlipVertical2,
} from 'lucide';

const ICONS = {
  power: Power, sun: Sun, sofa: Sofa, film: Film, moon: Moon, door: DoorOpen,
  ceiling: LampCeiling, fanBulb: Lightbulb, pendant: Lamp, spots: Lightbulb, floor: LampFloor, table: LampDesk, strip: Sparkles,
  cool: Snowflake, heat: Flame, flame: Flame, dry: Droplets, fan: Fan, auto: RefreshCw, wind: Wind, leaf: Leaf,
  down: ChevronDown, back: ChevronLeft, plus: Plus, minus: Minus, thermo: Thermometer,
  sliders: SlidersHorizontal, check: Check, home: House, settings: Settings2, ac: AirVent,
  folder: FolderOpen, plug: Plug, dim: SunDim, bright: SunMedium, tv: Tv, bed: BedDouble,
  palette: Palette, sparkles: Sparkles, close: X,
  shield: ShieldCheck, link: Link2, copy: Copy, chat: MessageSquareText, book: BookOpen, terminal: Terminal,
  rotate: RotateCcw, globe: Globe, laptop: Laptop, clock: Clock, box: Box, download: Download, undo: Undo2, redo: Redo2,
  activity: Activity, key: KeyRound, external: ArrowUpRight, camera: Camera, stop: Square,
  homeassistant: HouseWifi, phone: Smartphone, radar: Radar, ok: CircleCheck, alert: CircleAlert,
  next: ChevronRight, unlink: Unlink, spinner: LoaderCircle, bridge: Router, bulb: Lightbulb,
  lock: Lock, unlock: Unlock, eye: Eye, eyeOff: EyeOff, maximize: Maximize2, minimize: Minimize2,
  zoomIn: ZoomIn, zoomOut: ZoomOut, move: Move,
  star: Star, calendar: Calendar, qr: QrCode, history: History, layers: Layers,
  bookmark: Bookmark, trash: Trash2, play: Play, sync: RefreshCw,
  mic: Mic, music: Volume2, mute: VolumeX, screen: Monitor, zap: Zap, walk: Footprints,
  rain: CloudRain, search: Search, image: Image, timer: Timer, away: Plane,
  ruler: Ruler, alarm: AlarmClock, compass: Compass,
  battery: Battery, batteryCharging: BatteryCharging, up: ChevronUp,
  video: Video, videoOff: VideoOff, bell: Bell, bellOff: BellOff, siren: Megaphone,
  grid: LayoutGrid, dashboard: LayoutDashboard, pause: Pause, skipBack: SkipBack, skipForward: SkipForward,
  wifi: Wifi, drive: HardDrive, checkAll: CheckCheck, radio: Radio, flip: FlipVertical2,
};

export function icon(name, size = 18, stroke = 1.8) {
  const el = createElement(ICONS[name] || ICONS.sparkles);
  el.setAttribute('width', size);
  el.setAttribute('height', size);
  el.setAttribute('stroke-width', stroke);
  el.classList.add('icon');
  return el;
}
