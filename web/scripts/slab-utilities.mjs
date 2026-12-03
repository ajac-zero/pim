/** Original utility drawings. Bodies are closed centerlines, never stroked outlines. */
export const circle = (x, y, r) => `M${x-r} ${y}a${r} ${r} 0 1 0 ${2*r} 0a${r} ${r} 0 1 0 ${-2*r} 0Z`;
export const box = (x, y, w, h, r = 2) => `M${x+r} ${y}h${w-2*r}q${r} 0 ${r} ${r}v${h-2*r}q0 ${r} ${-r} ${r}h${2*r-w}q${-r} 0 ${-r} ${-r}v${2*r-h}q0 ${-r} ${r} ${-r}Z`;
const body = (d, strokes = "") => ({ bodies: [d], strokes });
const line = (strokes) => ({ bodies: [], strokes });
const window = box(3, 3.5, 18, 15);
const file = "M6 3h8l4 4v11q0 1-1 1H6q-1 0-1-1V4q0-1 1-1Z";
const fold = "M13 3.5V8h4.5";
const shield = "M4.5 6.1Q8.5 5.7 12 3.3q3.5 2.4 7.5 2.8v5.4c0 3.9-3.2 6.6-7.5 8-4.3-1.4-7.5-4.1-7.5-8Z";
const image = box(3, 3.5, 18, 15);
const mountains = "m4 15 5-5 5 5 3-3 3 3M16 7h.01";
const user = [circle(12, 6.5, 3), "M5 18q0-6 7-6t7 6v1H5Z"];
const plug = "M6 8h12v4a6 6 0 0 1-12 0Z";
const chevron = (d) => line(d);
// A pushpin: a tall head on a wide collar, with the needle below.
const pin = (strokes) => ({ bodies: [box(8.8, 3, 6.4, 8, 1.2), box(5.5, 9.5, 13, 4, 1.5)], strokes });
// Two open capsule halves and the bar between them, turned by `deg` around the icon's center.
const links = (deg, half, r) => {
  const a = (deg * Math.PI) / 180;
  const p = (x, y) => [12 + x * Math.cos(a) - y * Math.sin(a), 11 + x * Math.sin(a) + y * Math.cos(a)].map((n) => +n.toFixed(2)).join(" ");
  const c = r - half;
  const e = 2.6;
  return line(`M${p(-e, r)}L${p(c, r)}A${r} ${r} 0 0 1 ${p(c, -r)}L${p(-e, -r)}M${p(e, -r)}L${p(-c, -r)}A${r} ${r} 0 0 1 ${p(-c, r)}L${p(e, r)}M${p(c, 0)}L${p(-c, 0)}`);
};

export const utilities = {
  Activity: { bodies: [], solid: "M2.4 11.5h4.2l3.2-8.8 4.2 17.1 3-8.3h4.6", strokes: "" },
  AlertCircle: body(circle(12, 10.5, 8), "M12 6.5v5m0 3h.01"),
  AppWindow: body(window, "M3.5 8h17M7 6h.01m3 0h.01"),
  Archive: { bodies: [box(3, 3.5, 18, 4, 1), box(5, 7.5, 14, 11, 1)], strokes: "M10 11.5h4" },
  ArrowDownIcon: line("M12 4v14m-6-6 6 6 6-6"),
  ArrowLeft: line("M20 11H4m6-6-6 6 6 6"),
  ArrowUp: line("M12 19V4m-6 6 6-6 6 6"),
  ArrowUpRight: line("M5 18 19 4M9 4h10v10"),
  ArrowDownRight: line("m5 4 14 14M9 18h10V8"),
  AtSign: { bodies: [circle(12, 10.5, 3.5)], strokes: "M15.5 7v7h2q3 0 3-3.5a8.5 8.5 0 1 0-4 7.2" },
  Bell: body("M5 13.5V9a7 7 0 0 1 14 0v4.5l2 3H3Z", "M12 1.5v1M10 21h4"),
  Blocks: { bodies: [box(3, 3, 7, 7, 1), box(14, 3, 7, 7, 1), box(3, 14, 7, 5.5, 1)], strokes: "M17.5 13.5v6m-3-3h6" },
  CalendarClock: body(box(3, 4, 17, 15), "M7 2.5v4m9-4v4M3.5 9h16M12 12v3h3"),
  Check: line("m4.5 11 5 5L20 5.5"),
  CheckCheck: line("m2.5 11 4 4L16 5.5m-5 9.5 2 2L22 8"),
  ChevronDown: chevron("m6 8 6 6 6-6"),
  ChevronLeft: chevron("m15 5-6 6 6 6"),
  ChevronRight: chevron("m9 5 6 6-6 6"),
  ChevronUpIcon: chevron("m6 14 6-6 6 6"),
  CircleHelp: body(circle(12, 10.5, 8), "M9.5 8a2.5 2.5 0 1 1 4 2L12 11v1m0 3h.01"),
  CircleIcon: body(circle(12, 10.5, 8)),
  CornerDownRight: line("M5 4v6q0 3 3 3h11m-5-5 5 5-5 5"),
  CornerDownLeft: line("M19 4v6q0 3-3 3H5m5-5-5 5 5 5"),
  Clock: body(circle(12, 10.5, 8), "M12 5.5v5l3 2"),
  Package: body("m12 2.5 8 4.5v9l-8 4-8-4V7Z", "m4.5 7.3 7.5 4 7.5-4M12 11.5v8"),
  Code: line("m7 6-5 5 5 5m10-10 5 5-5 5M14 3l-4 16"),
  Compass: body(circle(12, 10.5, 8), "m15.5 7-2 5-5 2 2-5Z"),
  Contact: body(box(4, 3, 16, 16), "M2.5 7h3m-3 8h3M9 15q3-4 6 0M12 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"),
  Copy: { bodies: [box(8, 7.5, 13, 13)], strokes: "M14.5 3.5H6q-2 0-2 2V14" },
  Download: line("M12 3v11m-5-5 5 5 5-5M4 15v4h16v-4"),
  Pin: pin("M12 14v7"),
  PinOff: pin("M12 14v7M3 2l18 19"),
  ExternalLink: line("M19 12v6H4V4h6m3-1h8v8M11 13 21 3"),
  Eye: body("M2.5 11Q12-2 21.5 11 12 24 2.5 11Z", circle(12, 11, 3)),
  FileCode2: body(file, `${fold}m-7.5 3-2 2 2 2m4-4 2 2-2 2`),
  Workflow: { bodies: [box(3, 3, 6, 5, 1), box(15, 14, 6, 5, 1)], strokes: "M6 10v6h7m-3-3 3 3-3 3M9 5.5h9V12" },
  FileArchive: body(file, `${fold}M12 11v4`),
  FileAudio: body(file, `${fold}M13.5 10.5v6m0-6 2.5 1M10.5 16.5h3`),
  FileIcon: body(file, fold),
  FileImage: body(file, `${fold}M8 15l2-3 5 4M8 8h.01`),
  FileSpreadsheet: body(file, `${fold}M8 11h7m-7 4h7M11.5 11v4`),
  FileText: body(file, `${fold}M8 11h7m-7 4h5`),
  FileVideo: body(file, `${fold}M9 10.5l5 3-5 3Z`),
  FoldVertical: line("M4 3h16M7 6l5 4 5-4M12 4v6M7 16l5-4 5 4M12 12v7M4 20h16"),
  Folder: body("M3 6q0-2 2-2h5l2 3h7q2 0 2 2v8q0 2-2 2H5q-2 0-2-2Z"),
  FolderInput: body("M3 6q0-2 2-2h5l2 3h7q2 0 2 2v8q0 2-2 2H5q-2 0-2-2Z", "M8.5 13h7m-3-3 3 3-3 3"),
  FolderPlus: body("M3 6q0-2 2-2h5l2 3h7q2 0 2 2v8q0 2-2 2H5q-2 0-2-2Z", "M12 10.5v5m-2.5-2.5h5"),
  GitFork: { bodies: [circle(6, 5, 2), circle(18, 5, 2), circle(12, 17, 2)], strokes: "M6 8v1q0 3 6 3t6-3V8m-6 4v2" },
  History: line("M4 7a8 8 0 1 1 .5 9M3 3v5h5M12 6v5l4 2"),
  ImageIcon: body(image, mountains),
  ImagePlus: body(image, `${mountains}M9 4V1.5M7.5 3h3`),
  KeyRound: body("M9.5 13a5.5 5.5 0 1 1 3-3L21 18l-3 2-2-2v-2h-2Z", "M7 6.5h.01"),
  Lock: body(box(5, 9, 14, 10), "M8 9V6a4 4 0 0 1 8 0v3M12 13v2"),
  Hourglass: { bodies: ["M7 3.2H17C17 7.4 13.2 9.2 13.2 11.2S17 15 17 19.2H7C7 15 10.8 13.2 10.8 11.2S7 7.4 7 3.2Z"], strokes: "M4.8 3.2h14.4M4.8 19.2h14.4" },
  Link: links(-45, 10.8, 4.4),
  Link2: links(0, 9.5, 5),
  ListChecks: line("m3 6 1.5 1.5L7 5m-4 7 1.5 1.5L7 11m-4 7 1.5 1.5L7 17M11 6h10m-10 6h10m-10 6h10"),
  ListFilter: line("M3 5h18M6 11h12m-9 6h6"),
  Loader2: line("M12 3a8 8 0 1 1-8 8"),
  LogIn: line("M13 3h7v16h-7M2 11h13m-5-5 5 5-5 5"),
  LogOut: line("M10 3H3v16h7m2-8h10m-5-5 5 5-5 5"),
  Maximize2: line("M14 3h7v7m-8 1 8-8M3 12v7h7m1-8-8 8"),
  MessageCircle: body("M20.5 10c0 5-4 8-8.5 8-2 0-3.5-.5-5-1.5L3 19l1.5-5C.5 6 7 2.5 12 2.5c5 0 8.5 3 8.5 7.5Z"),
  MessagesSquare: { bodies: [box(3, 3, 14, 11)], strokes: "M8 17v1h8l4 3V9" },
  ChatNew: body("M4 4h16v12H9l-5 4Z", "M12 7v6m-3-3h6"),
  Monitor: body(box(3, 3, 18, 13), "M12 16v5m-4 0h8"),
  Moon: body("M19.5 14.5A8.5 8.5 0 1 1 9 3 7 7 0 0 0 19.5 14.5Z"),
  MoreHorizontal: line("M5 11h.01M12 11h.01M19 11h.01"),
  PanelLeft: body(window, "M9 4v14"),
  Pause: line("M8 4v14m8-14v14"),
  Printer: { bodies: [box(3, 8, 18, 8), box(7, 13, 10, 6, 1)], strokes: "M7 8V3h10v5M17 11h.01M7 16v-3h10v3" },
  ChartColumn: line("M3 3v16h18M7 15v-5m5 5V5m5 10V8"),
  Presentation: body(box(3, 3, 18, 13), "M12 16v5m-4 0h8M7 12l4-4 3 3 3-4"),
  Play: body("M7 3.5q-1-.5-1 1v13q0 1.5 1 .8l13-7q1-.6 0-1.2Z"),
  Plug: body(plug, "M8.5 3v5m7-5v5M12 18v3"),
  Mic: body(box(9, 2.5, 6, 12, 3), "M5.5 10v1a6.5 6.5 0 0 0 13 0v-1M12 17.5V21m-3 0h6"),
  Paperclip: line("M19.99 11.23L12.0 19.22a5.17 5.17 0 0 1-7.33-7.33L12.66 3.9a3.48 3.48 0 0 1 4.89 4.89L9.56 16.78a1.79 1.79 0 0 1-2.54-2.54l7.43-7.43"),
  Plus: line("M12 4v14M5 11h14"),
  Minus: line("M5 11h14"),
  Menu: line("M4 5h16M4 11h16M4 17h16"),
  Power: line("M7 5a8 8 0 1 0 10 0M12 2v9"),
  Puzzle: body("M4 4h6a2.5 2.5 0 1 1 5 0h5v6a2.5 2.5 0 1 1 0 5v4H4v-5a2.5 2.5 0 1 0 0-5Z"),
  RefreshCw: line("M3 9a8 8 0 0 1 14-4l3 3m0-5v5h-5M21 13A8 8 0 0 1 7 17l-3-3m0 5v-5h5"),
  Repeat: line("M4 10V6h16m-4-4 4 4-4 4M20 12v5H4m4-4-4 4 4 4"),
  RotateCcw: line("M4 7a8 8 0 1 1 .5 9M3 3v5h5"),
  Search: body(circle(10, 9, 6.5), "m15 14 6 6"),
  Server: { bodies: [box(3, 3, 18, 6, 1.5), box(3, 13, 18, 6, 1.5)], strokes: "M7 6h.01M7 16h.01M12 6h5m-5 10h5" },
  Settings: body("M10 2.5h4l.7 2.7 2.3 1.3 2.7-.7 2 3.4-2 2v2.6l2 2-2 3.4-2.7-.7-2.3 1.3-.7 1h-4l-.7-1L7 18.5l-2.7.7-2-3.4 2-2v-2.6l-2-2 2-3.4 2.7.7 2.3-1.3Z", circle(12, 12, 3)),
  Shapes: { bodies: ["m7 3 4 6H3Z", circle(17, 7, 3.3), box(6, 14, 10, 5.5, 1)], strokes: "" },
  ShieldAlert: body(shield, "M12 7v5m0 3h.01"),
  ScrollText: body("M6 3h13v13q0 3-3 3H5q-3 0-3-3v-2h4Z", "M6 3Q3 3 3 6v3h3M6 14h8v2q0 3 2 3M9 7h7m-7 3h5"),
  ShieldCheck: body(shield, "m8.5 11 2.5 2.5 5-5"),
  Sliders: { bodies: [circle(7, 14, 2.8), circle(17, 7, 2.8)], strokes: "M7 3v5m10 7.5v4" },
  SlidersHorizontal: { bodies: [circle(16, 6, 2.8), circle(8, 15.5, 2.8)], strokes: "M3 6h7.5M13.5 15.5H21" },
  Smartphone: body(box(6.5, 2.5, 11, 17, 2), "M10 5h4m-2 11h.01"),
  Square: body(box(4, 3, 16, 16)),
  Sun: { bodies: [circle(12, 10.5, 4)], strokes: "M12 1.5v2m0 14v2m-9-9h2m14 0h2M5.5 4l1.5 1.5m10 10 1.5 1.5m0-13L17 5.5m-10 10L5.5 17" },
  Terminal: body(window, "m7 8 3 3-3 3m6 0h4"),
  Trash2: body("M6 6h12l-1 13H7Z", "M3 5h18M9 5V2h6v3M10 9v6m4-6v6"),
  TriangleAlert: body("M10.5 3.5q1.5-2.5 3 0l8 13q1 2-1.5 2H4q-2.5 0-1.5-2Z", "M12 8v4m0 3h.01"),
  Unplug: body(plug, "M8.5 3v5m7-5v5M12 18v3M3 2l18 19"),
  Upload: line("M12 15V3m-5 5 5-5 5 5M4 15v4h16v-4"),
  UserPlus: { bodies: [circle(9, 6.5, 3), "M3 18q0-6 6-6t6 6v1H3Z"], strokes: "M19 6v6m-3-3h6" },
  UserRound: { bodies: user, strokes: "" },
  Users: { bodies: [circle(9, 6, 3), "M3 18q0-6 6-6t6 6v1H3Z"], strokes: "M16 3a3 3 0 0 1 0 6m2 3q4 1 4 6h-3" },
  DollarSign: line("M17 5c-9-5-14 5-5 6s5 10-5 6M12 1v20"),
  X: line("m5 4 14 14M19 4 5 18"),
};
