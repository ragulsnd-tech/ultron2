"use client";

import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import JarvisOrb from "@/components/JarvisOrb";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

type Message = {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
};

type ChatSession = {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
};

type ScheduleItem = {
  id: string;
  title: string;
  time: string;
  kind: "event" | "reminder";
  done?: boolean;
};

type VoiceLang = "en-IN" | "en-GB" | "en-US";

type SpeechRecognitionAlternativeLike = {
  transcript?: string;
};

type SpeechRecognitionResultLike = {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
};

type SpeechRecognitionResultEvent = {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
};

type SpeechRecognitionInstance = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
};

type BatteryManagerLike = {
  level: number;
  charging: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
};

/* -------------------------------------------------------------------------- */
/* Constants & Helpers                                                        */
/* -------------------------------------------------------------------------- */

const STORAGE_KEY = "jarvis-chat-sessions";
const ACTIVE_KEY = "jarvis-active-chat";
const SCHEDULE_KEY = "jarvis-schedule-items";
const WEATHER_CACHE_KEY = "jarvis-weather-cache";
const MAX_HISTORY_TO_API = 30;

const WAKE_WORD_REGEX =
  /^(?:hey\s+|ok\s+|okay\s+|hi\s+|hello\s+|wake\s+up\s+|open\s+)?jarvis[\s,.!?-]*(.*)$/i;

const SLEEP_COMMAND_REGEX =
  /^(?:jarvis[\s,.-]*)?(?:close\s+jarvis|exit\s+jarvis|quit\s+jarvis|jarvis\s+sleep|go\s+to\s+sleep|sleep\s+mode|standby\s+mode|close\s+app)[.!?]*$/i;

function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function getTimeGreeting(): string {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 12) return "Good Morning Sir";
  if (hour >= 12 && hour < 17) return "Good Afternoon Sir";
  if (hour >= 17 && hour < 21) return "Good Evening Sir";
  return "Good Night Sir";
}

function createWelcomeMessage(): Message {
  return {
    id: makeId(),
    role: "assistant",
    text: "Vanakkam! Naan JARVIS. Enna help venum?",
    ts: Date.now(),
  };
}

function makeChat(): ChatSession {
  return {
    id: makeId(),
    title: "New chat",
    messages: [createWelcomeMessage()],
    updatedAt: Date.now(),
  };
}

function getLocalDate(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return date.toLocaleDateString("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function cleanTextForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Safe recursive-descent arithmetic evaluator
 */
function evaluateMath(expr: string): number | null {
  const clean = expr.replace(/\s+/g, "");
  if (!clean || clean.length > 120) return null;

  let pos = 0;

  const parseExpression = (): number => {
    let val = parseTerm();
    while (pos < clean.length && (clean[pos] === "+" || clean[pos] === "-")) {
      const op = clean[pos++];
      const right = parseTerm();
      val = op === "+" ? val + right : val - right;
    }
    return val;
  };

  const parseTerm = (): number => {
    let val = parseFactor();
    while (
      pos < clean.length &&
      (clean[pos] === "*" || clean[pos] === "/" || clean[pos] === "%")
    ) {
      const op = clean[pos++];
      const right = parseFactor();
      if ((op === "/" || op === "%") && right === 0) {
        throw new Error("Division by zero");
      }
      val = op === "*" ? val * right : op === "/" ? val / right : val % right;
    }
    return val;
  };

  const parseFactor = (): number => {
    if (clean[pos] === "+") {
      pos++;
      return parseFactor();
    }
    if (clean[pos] === "-") {
      pos++;
      return -parseFactor();
    }
    if (clean[pos] === "(") {
      pos++;
      const inner = parseExpression();
      if (clean[pos] !== ")") throw new Error("Unbalanced parenthesis");
      pos++;
      return inner;
    }
    const start = pos;
    let sawDigit = false;
    let sawDot = false;
    while (pos < clean.length) {
      const ch = clean[pos];
      if (ch >= "0" && ch <= "9") {
        sawDigit = true;
        pos++;
      } else if (ch === "." && !sawDot) {
        sawDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (!sawDigit) throw new Error("Invalid number");
    const num = Number(clean.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error("Invalid number");
    return num;
  };

  try {
    const result = parseExpression();
    if (pos !== clean.length || !Number.isFinite(result)) return null;
    return Number(result.toPrecision(12));
  } catch {
    return null;
  }
}

function getUtilityReply(prompt: string): string | null {
  const text = prompt.toLowerCase().trim();

  const dateCommands: [RegExp, number][] = [
    [
      /^(?:what(?:'s| is)? the date today|date today|today(?:'s)? date|date|today)$/,
      0,
    ],
    [
      /^(?:yesterday|yesterday's date|date yesterday|what date was yesterday)$/,
      -1,
    ],
    [/^(?:tomorrow|tomorrow's date|date tomorrow|what date is tomorrow)$/, 1],
    [/^(?:day before yesterday|2 days ago|date 2 days ago)$/, -2],
    [/^(?:day after tomorrow|after tomorrow)$/, 2],
  ];

  for (const [pattern, offset] of dateCommands) {
    if (pattern.test(text)) return getLocalDate(offset);
  }

  const future = text.match(/^after\s+(\d+)\s+days?$/);
  if (future) return getLocalDate(Number(future[1]));

  const past = text.match(/^(\d+)\s+days?\s+ago$/);
  if (past) return getLocalDate(-Number(past[1]));

  if (/^(?:what time is it|current time|time)$/.test(text)) {
    return new Date().toLocaleTimeString("en-IN", {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  }

  if (/^(?:what day is it|day today|today's day)$/.test(text)) {
    return getLocalDate(0).split(",")[0];
  }

  const square = text.match(
    /^(?:calculate\s+)?square\s+of\s+(-?\d+(?:\.\d+)?)$/
  );
  if (square) {
    const n = Number(square[1]);
    return `Square of ${n} is ${Number((n * n).toPrecision(12))}`;
  }

  const percentage = text.match(
    /^(?:calculate\s+)?(-?\d+(?:\.\d+)?)\s*(?:percent|percentage|%)\s+of\s+(-?\d+(?:\.\d+)?)$/
  );
  if (percentage) {
    const ans = (Number(percentage[1]) / 100) * Number(percentage[2]);
    return `Answer is ${Number(ans.toPrecision(12))}`;
  }

  const calc = text.match(/^(?:calculate|what is|what's|solve)\s+(.+)$/);
  const expression = calc ? calc[1] : text;

  if (
    /^[\d\s()+\-*/%.]+$/.test(expression) &&
    /\d/.test(expression) &&
    /[+\-*/%]/.test(expression)
  ) {
    const result = evaluateMath(expression);
    return result !== null
      ? `Answer is ${result}`
      : "Calculation expression correct-ah type pannu.";
  }

  return null;
}

const APP_LINKS: Record<string, string> = {
  youtube: "https://www.youtube.com/",
  whatsapp: "https://web.whatsapp.com/",
  instagram: "https://www.instagram.com/",
  telegram: "https://web.telegram.org/",
  gmail: "https://mail.google.com/",
  google: "https://www.google.com/",
  wikipedia: "https://www.wikipedia.org/",
  github: "https://github.com/",
  maps: "https://maps.google.com/",
  spotify: "https://open.spotify.com/",
};

function runOpenCommand(
  question: string
): { handled: false } | { handled: true; reply: string; status?: string } {
  const text = question.trim();

  const searchMatch = text.match(
    /^(?:google(?:\s+la)?|search(?:\s+google)?|search\s+for)\s+(.+)$/i
  );

  if (searchMatch) {
    const query = searchMatch[1].trim();
    window.open(
      `https://www.google.com/search?q=${encodeURIComponent(query)}`,
      "_blank",
      "noopener,noreferrer"
    );
    return {
      handled: true,
      reply: `Google-la "${query}" search open panninen.`,
      status: `Searched "${query}"`,
    };
  }

  const appMatch = text.match(
    /^(?:jarvis[, ]*)?(?:open|launch|start)\s+(.+?)(?:\s+app)?[.!?]*$/i
  );
  if (!appMatch) return { handled: false };

  const appName = appMatch[1].trim().toLowerCase();
  const url = APP_LINKS[appName];

  if (url) {
    window.open(url, "_blank", "noopener,noreferrer");
    return {
      handled: true,
      reply: `${appName.charAt(0).toUpperCase() + appName.slice(1)} open panninen.`,
      status: `${appName} opened`,
    };
  }

  return {
    handled: true,
    reply: `"${appName}"-ku website link set pannala.`,
  };
}

function selectPreferredVoice(
  voices: SpeechSynthesisVoice[],
  lang: VoiceLang
): SpeechSynthesisVoice | undefined {
  return (
    voices.find(
      (v) =>
        /male|david|mark|guy|daniel|james|george|rishi|fred|alex/i.test(
          v.name
        ) && v.lang.toLowerCase() === lang.toLowerCase()
    ) ||
    voices.find(
      (v) =>
        /male|david|mark|guy|daniel|james|george|rishi|fred|alex/i.test(
          v.name
        ) && /en-IN|en-GB|en-US/i.test(v.lang)
    ) ||
    voices.find((v) => v.lang.toLowerCase() === lang.toLowerCase()) ||
    voices.find((v) => /^en-(IN|GB|US)$/i.test(v.lang)) ||
    voices.find((v) => /^ta/i.test(v.lang))
  );
}

/* -------------------------------------------------------------------------- */
/* Styles                                                                     */
/* -------------------------------------------------------------------------- */

const s: Record<string, CSSProperties> = {
  hudShell: {
    height: "100dvh",
    minHeight: 0,
    width: "100%",
    background: "#07111f",
    color: "#d9eaff",
    fontFamily: "Inter, Arial, sans-serif",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    position: "relative",
  },
  topBar: {
    minHeight: 58,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: "10px 18px",
    background: "#0b1929",
    borderBottom: "1px solid #19334b",
    zIndex: 20,
  },
  topLeft: { display: "flex", alignItems: "center", gap: 10 },
  topRight: { display: "flex", alignItems: "center", gap: 10 },
  brandHud: {
    color: "#26dfff",
    fontSize: 18,
    fontWeight: 800,
    letterSpacing: 3,
  },
  onlineOrb: {
    width: 9,
    height: 9,
    borderRadius: "50%",
    display: "inline-block",
  },
  wakeBadge: {
    fontSize: 9,
    fontWeight: 800,
    letterSpacing: 1,
    padding: "3px 7px",
    borderRadius: 999,
    border: "1px solid #24506a",
    background: "#0e2236",
    color: "#26dfff",
    cursor: "pointer",
  },
  mobileNavBtn: {
    background: "#10263b",
    color: "#26dfff",
    border: "1px solid #24506a",
    borderRadius: 8,
    padding: "6px 10px",
    fontSize: 16,
    cursor: "pointer",
  },
  topClockWrap: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 2,
  },
  topTime: { color: "#e6f7ff", fontSize: 15, fontWeight: 700 },
  topDate: { color: "#7896b2", fontSize: 10 },
  weatherChip: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 9px",
    border: "1px solid #1d3d55",
    borderRadius: 20,
    color: "#a9c7df",
    fontSize: 11,
  },
  batteryChip: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    color: "#a9c7df",
    fontSize: 11,
  },
  batteryIcon: { color: "#26dfff" },
  batteryTrack: {
    width: 34,
    height: 8,
    border: "1px solid #52718a",
    borderRadius: 5,
    overflow: "hidden",
  },
  batteryFill: { display: "block", height: "100%", borderRadius: 5 },
  bodyGrid: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    display: "grid",
    gridTemplateColumns: "280px minmax(0, 1fr) 280px",
    gap: 12,
    padding: 12,
    overflow: "hidden",
  },
  sidePanel: {
    display: "flex",
    flexDirection: "column",
    gap: 12,
    minWidth: 0,
    overflowY: "auto",
  },
  panelCard: {
    background: "#0b1b2c",
    border: "1px solid #1b3850",
    borderRadius: 14,
    padding: 14,
  },
  greetingHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 14,
  },
  greetingTitle: {
    fontSize: 19,
    fontWeight: 800,
    color: "#e5f7ff",
  },
  greetingSub: {
    marginTop: 5,
    fontSize: 11,
    color: "#7896b2",
  },
  closeDrawerBtn: {
    background: "transparent",
    color: "#9bbbd2",
    border: "1px solid #29445b",
    borderRadius: 7,
    fontSize: 18,
    padding: "2px 8px",
    cursor: "pointer",
  },
  telemetryBox: {
    background: "#081523",
    border: "1px solid #18344b",
    borderRadius: 10,
    padding: 12,
    marginBottom: 14,
  },
  sectionLabel: {
    color: "#26dfff",
    fontSize: 10,
    fontWeight: 800,
    letterSpacing: 1.5,
    marginBottom: 10,
  },
  statRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    marginBottom: 12,
  },
  statKey: { width: 76, color: "#8ba9c2", fontSize: 10 },
  barTrack: {
    flex: 1,
    height: 5,
    background: "#1a3044",
    borderRadius: 5,
    overflow: "hidden",
  },
  barFill: { height: "100%", borderRadius: 5 },
  statVal: {
    width: 65,
    textAlign: "right",
    color: "#c4eaff",
    fontSize: 10,
  },
  netStatusRow: {
    display: "flex",
    alignItems: "center",
    gap: 7,
    marginTop: 10,
  },
  netDot: { width: 7, height: 7, borderRadius: "50%" },
  netLabel: { color: "#a9c7df", fontSize: 9, fontWeight: 700 },
  netSpeed: {
    marginLeft: "auto",
    color: "#26dfff",
    fontSize: 10,
  },
  configBox: {
    background: "#081523",
    border: "1px solid #18344b",
    borderRadius: 10,
    padding: 12,
  },
  configRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "10px 2px",
    borderBottom: "1px solid #183047",
  },
  configBtnRow: {
    width: "100%",
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "10px 2px",
    background: "transparent",
    border: "none",
    borderBottom: "1px solid #183047",
    cursor: "pointer",
    textAlign: "left",
  },
  configKey: { color: "#91abc2", fontSize: 11 },
  configValCyan: {
    color: "#26dfff",
    fontSize: 11,
    fontWeight: 700,
  },
  messageRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: 10,
    margin: "14px 0",
  },
  userMessageRow: { flexDirection: "row-reverse" },
  avatar: {
    flexShrink: 0,
    width: 34,
    height: 34,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "50%",
    background: "#12364b",
    border: "1px solid #26718c",
    color: "#26dfff",
    fontSize: 10,
    fontWeight: 800,
  },
  userAvatar: {
    background: "#26334c",
    borderColor: "#657ba0",
    color: "#d5e3ff",
  },
  messageBubble: {
    maxWidth: "82%",
    minWidth: 80,
    padding: "12px 14px",
    borderRadius: 12,
    overflowWrap: "anywhere",
  },
  assistantBubble: {
    background: "#10243a",
    border: "1px solid #21445e",
  },
  userBubble: {
    background: "#123c50",
    border: "1px solid #24718b",
  },
  messageHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 14,
    marginBottom: 8,
  },
  messageRole: {
    color: "#26dfff",
    fontSize: 10,
    fontWeight: 800,
  },
  messageContent: {
    color: "#d8e9f7",
    fontSize: 14,
    lineHeight: 1.65,
    whiteSpace: "pre-wrap",
  },
  speakMiniButton: {
    background: "transparent",
    border: "1px solid #31536b",
    borderRadius: 6,
    color: "#8ddfff",
    padding: "4px 7px",
    fontSize: 10,
    cursor: "pointer",
  },
  historyRow: {
    display: "flex",
    alignItems: "center",
    gap: 5,
    padding: 5,
    borderRadius: 8,
  },
  activeHistory: { background: "#12334a" },
  historyButton: {
    flex: 1,
    display: "flex",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    padding: 8,
    background: "transparent",
    border: "none",
    color: "#c6dced",
    cursor: "pointer",
    textAlign: "left",
  },
  historyDot: { color: "#26dfff", fontSize: 10 },
  historyText: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: 12,
  },
  deleteButton: {
    background: "transparent",
    border: "none",
    color: "#ff7183",
    fontSize: 19,
    cursor: "pointer",
  },
  composerOuter: {
    padding: 12,
    background: "#091827",
    borderTop: "1px solid #1b3850",
  },
  composerPill: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: 8,
    background: "#10243a",
    border: "1px solid #28516b",
    borderRadius: 14,
  },
  textarea: {
    flex: 1,
    minWidth: 0,
    resize: "vertical",
    background: "transparent",
    border: "none",
    outline: "none",
    color: "#e2f4ff",
    fontSize: 14,
    padding: 8,
  },
  composerActions: { display: "flex", alignItems: "center", gap: 7 },
  hudIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 9,
    background: "#142e45",
    border: "1px solid #31536b",
    color: "#9fcce5",
    cursor: "pointer",
  },
  hudIconBtnActive: {
    color: "#26dfff",
    borderColor: "#26dfff",
    background: "#123b50",
  },
  sendBtn: {
    width: 38,
    height: 36,
    borderRadius: 9,
    background: "#087eaa",
    border: "1px solid #26dfff",
    color: "#ffffff",
    cursor: "pointer",
  },
  stopBtn: {
    width: 38,
    height: 36,
    borderRadius: 9,
    background: "#8e263b",
    border: "1px solid #ff647c",
    color: "#ffffff",
    cursor: "pointer",
  },
  standbyOverlay: {
    position: "fixed",
    inset: 0,
    zIndex: 100,
    background: "radial-gradient(circle at center, #081829 0%, #030912 100%)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 18,
    padding: 24,
    textAlign: "center",
  },
  wakePillBtn: {
    padding: "12px 24px",
    borderRadius: 999,
    background: "#0c2b42",
    border: "1px solid #26dfff",
    color: "#26dfff",
    fontSize: 13,
    fontWeight: 800,
    letterSpacing: 1.5,
    cursor: "pointer",
    boxShadow: "0 0 20px rgba(38, 223, 255, 0.25)",
  },
};

/* -------------------------------------------------------------------------- */
/* Isolated Performance Subcomponents                                         */
/* -------------------------------------------------------------------------- */

const LiveClock = memo(function LiveClock() {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  if (!now) {
    return (
      <div className="jarvis-clock" style={s.topClockWrap}>
        <span style={s.topTime}>--:--:--</span>
        <span style={s.topDate}>Loading date...</span>
      </div>
    );
  }

  return (
    <div className="jarvis-clock" style={s.topClockWrap}>
      <span style={s.topTime}>
        {now.toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
        })}
      </span>
      <span style={s.topDate}>
        {now.toLocaleDateString("en-IN", {
          month: "long",
          day: "numeric",
          year: "numeric",
        })}
      </span>
    </div>
  );
});

const BatteryIndicator = memo(function BatteryIndicator() {
  const [battery, setBattery] = useState<{
    level: number;
    charging: boolean;
  } | null>(null);

  useEffect(() => {
    let mounted = true;
    let manager: BatteryManagerLike | null = null;

    const update = () => {
      if (!manager || !mounted) return;
      setBattery({
        level: Math.round(manager.level * 100),
        charging: manager.charging,
      });
    };

    const nav = navigator as Navigator & {
      getBattery?: () => Promise<BatteryManagerLike>;
    };

    if (typeof nav.getBattery === "function") {
      nav
        .getBattery()
        .then((bm) => {
          if (!mounted) return;
          manager = bm;
          update();
          bm.addEventListener("levelchange", update);
          bm.addEventListener("chargingchange", update);
        })
        .catch(() => {});
    }

    return () => {
      mounted = false;
      if (manager) {
        manager.removeEventListener("levelchange", update);
        manager.removeEventListener("chargingchange", update);
      }
    };
  }, []);

  if (!battery) {
    return (
      <div style={s.batteryChip} title="Power status">
        <span style={s.batteryIcon}>⚡</span>
        <span>AC</span>
      </div>
    );
  }

  return (
    <div style={s.batteryChip} title={battery.charging ? "Charging" : "Battery"}>
      <span style={s.batteryTrack}>
        <span
          style={{
            ...s.batteryFill,
            width: `${battery.level}%`,
            background: battery.level < 20 ? "#ff5b6e" : "#1de2ff",
          }}
        />
      </span>
      <span>
        {battery.level}%{battery.charging ? "⚡" : ""}
      </span>
    </div>
  );
});

const WeatherChip = memo(function WeatherChip() {
  const [weather, setWeather] = useState<string>("Local");

  useEffect(() => {
    let active = true;
    try {
      const cached = sessionStorage.getItem(WEATHER_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as { label: string; ts: number };
        if (Date.now() - parsed.ts < 30 * 60 * 1000) {
          setWeather(parsed.label);
          return;
        }
      }
    } catch {}

    if (!("geolocation" in navigator)) return;

    const controller = new AbortController();
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        if (!active) return;
        try {
          const { latitude, longitude } = pos.coords;
          const res = await fetch(
            `https://api.open-meteo.com/v1/forecast?latitude=${latitude.toFixed(
              2
            )}&longitude=${longitude.toFixed(2)}&current=temperature_2m`,
            { signal: controller.signal }
          );
          if (!res.ok) return;
          const data = await res.json();
          const temp = data?.current?.temperature_2m;
          if (typeof temp === "number" && active) {
            const label = `${Math.round(temp)}°C Live`;
            setWeather(label);
            try {
              sessionStorage.setItem(
                WEATHER_CACHE_KEY,
                JSON.stringify({ label, ts: Date.now() })
              );
            } catch {}
          }
        } catch {}
      },
      () => {},
      { timeout: 4000, maximumAge: 600000 }
    );

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  return (
    <div style={s.weatherChip} title="Weather telemetry">
      <span style={{ color: "#38d9ff" }}>☁</span>
      <span>{weather}</span>
    </div>
  );
});

const SystemTelemetry = memo(function SystemTelemetry() {
  const [stats, setStats] = useState({
    fps: 60,
    memPct: 24,
    memLabel: "Nominal",
    cores: 4,
    netSpeed: "Online",
    online: true,
  });

  useEffect(() => {
    let rafId = 0;
    let frames = 0;
    let lastTime = performance.now();

    const measureFps = (now: number) => {
      frames++;
      if (now - lastTime >= 1000) {
        const fps = Math.min(
          120,
          Math.round((frames * 1000) / (now - lastTime))
        );
        frames = 0;
        lastTime = now;

        const perf = performance as Performance & {
          memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
        };
        const nav = navigator as Navigator & {
          deviceMemory?: number;
          connection?: { downlink?: number; effectiveType?: string };
        };

        let memPct = 28;
        let memLabel = nav.deviceMemory
          ? `${nav.deviceMemory} GB RAM`
          : "Nominal";
        if (perf.memory) {
          const usedMb = Math.round(perf.memory.usedJSHeapSize / 1048576);
          const limitMb = Math.round(perf.memory.jsHeapSizeLimit / 1048576);
          memPct = Math.min(100, Math.round((usedMb / limitMb) * 100));
          memLabel = `${usedMb} MB Heap`;
        }

        const downlink = nav.connection?.downlink;
        const netSpeed = navigator.onLine
          ? downlink
            ? `${downlink} Mbps`
            : nav.connection?.effectiveType?.toUpperCase() || "Connected"
          : "Offline";

        setStats({
          fps,
          memPct,
          memLabel,
          cores: navigator.hardwareConcurrency || 4,
          netSpeed,
          online: navigator.onLine,
        });
      }
      rafId = window.requestAnimationFrame(measureFps);
    };

    rafId = window.requestAnimationFrame(measureFps);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const fpsPct = Math.min(100, Math.round((stats.fps / 60) * 100));

  return (
    <div style={s.telemetryBox}>
      <div style={s.sectionLabel}>SYSTEM STATS</div>

      <div style={s.statRow}>
        <span style={s.statKey}>Render FPS</span>
        <div style={s.barTrack}>
          <div
            style={{
              ...s.barFill,
              width: `${fpsPct}%`,
              background: stats.fps >= 45 ? "#26f2b3" : "#ff9b42",
            }}
          />
        </div>
        <span style={s.statVal}>{stats.fps} fps</span>
      </div>

      <div style={s.statRow}>
        <span style={s.statKey}>CPU Threads</span>
        <div style={s.barTrack}>
          <div
            style={{
              ...s.barFill,
              width: `${Math.min(100, stats.cores * 8)}%`,
              background: "#20d6ff",
            }}
          />
        </div>
        <span style={s.statVal}>{stats.cores} Cores</span>
      </div>

      <div style={s.statRow}>
        <span style={s.statKey}>JS Memory</span>
        <div style={s.barTrack}>
          <div
            style={{
              ...s.barFill,
              width: `${stats.memPct}%`,
              background: "#7d6bff",
            }}
          />
        </div>
        <span style={s.statVal}>{stats.memLabel}</span>
      </div>

      <div style={s.netStatusRow}>
        <span
          style={{
            ...s.netDot,
            background: stats.online ? "#29f297" : "#ff5a6e",
            boxShadow: stats.online ? "0 0 8px #29f297" : "0 0 8px #ff5a6e",
          }}
        />
        <span style={s.netLabel}>
          {stats.online ? "NET ONLINE" : "NET OFFLINE"}
        </span>
        <span style={s.netSpeed}>{stats.netSpeed}</span>
      </div>
    </div>
  );
});

const MessageBubble = memo(function MessageBubble({
  message,
  onSpeak,
}: {
  message: Message;
  onSpeak: (text: string) => void;
}) {
  const isUser = message.role === "user";

  return (
    <div
      style={{
        ...s.messageRow,
        ...(isUser ? s.userMessageRow : {}),
      }}
    >
      <div style={{ ...s.avatar, ...(isUser ? s.userAvatar : {}) }}>
        {isUser ? "YOU" : "J"}
      </div>

      <div
        style={{
          ...s.messageBubble,
          ...(isUser ? s.userBubble : s.assistantBubble),
        }}
      >
        <div style={s.messageHeader}>
          <span style={s.messageRole}>{isUser ? "You" : "J.A.R.V.I.S"}</span>
          {!isUser && (
            <button
              type="button"
              style={s.speakMiniButton}
              onClick={() => onSpeak(message.text)}
              title="Read aloud"
            >
              🔊 Speak
            </button>
          )}
        </div>
        <div style={s.messageContent}>{message.text}</div>
      </div>
    </div>
  );
});

const SessionRow = memo(function SessionRow({
  chat,
  isActive,
  onSelect,
  onDelete,
}: {
  chat: ChatSession;
  isActive: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div
      style={{
        ...s.historyRow,
        ...(isActive ? s.activeHistory : {}),
      }}
    >
      <button
        type="button"
        style={s.historyButton}
        onClick={() => onSelect(chat.id)}
      >
        <span style={s.historyDot}>●</span>
        <span style={s.historyText}>{chat.title}</span>
      </button>

      <button
        type="button"
        style={s.deleteButton}
        title="Delete chat"
        onClick={() => onDelete(chat.id)}
      >
        ×
      </button>
    </div>
  );
});

const ChatComposer = memo(function ChatComposer({
  loading,
  listening,
  voiceMode,
  onSend,
  onStop,
  onMic,
  onToggleVoiceMode,
}: {
  loading: boolean;
  listening: boolean;
  voiceMode: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onMic: () => void;
  onToggleVoiceMode: () => void;
}) {
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || loading) return;
    setDraft("");
    onSend(trimmed);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  return (
    <div style={s.composerOuter}>
      <div style={s.composerPill}>
        <textarea
          ref={inputRef}
          style={s.textarea}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder='Say "Jarvis..." or type here...'
          rows={1}
          disabled={loading}
        />

        <div style={s.composerActions}>
          <button
            type="button"
            style={{
              ...s.hudIconBtn,
              ...(listening ? s.hudIconBtnActive : {}),
            }}
            onClick={onMic}
            title="Voice input / Wake listener"
            disabled={loading}
          >
            🎙
          </button>

          <button
            type="button"
            style={{
              ...s.hudIconBtn,
              ...(voiceMode ? s.hudIconBtnActive : {}),
            }}
            onClick={onToggleVoiceMode}
            title={voiceMode ? "Switch to Chat view" : "Switch to Orb HUD view"}
          >
            ◎
          </button>

          {loading ? (
            <button
              type="button"
              style={s.stopBtn}
              onClick={onStop}
              title="Stop generating"
            >
              ■
            </button>
          ) : (
            <button
              type="button"
              style={{
                ...s.sendBtn,
                opacity: draft.trim() ? 1 : 0.45,
              }}
              onClick={submit}
              disabled={!draft.trim()}
              title="Send message"
            >
              ▶
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* Main Page                                                                  */
/* -------------------------------------------------------------------------- */

export default function ChatPage() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeId, setActiveId] = useState("");
  const [schedule, setSchedule] = useState<ScheduleItem[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [loading, setLoading] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);
  const [alwaysOnWake, setAlwaysOnWake] = useState(true);
  const [autoListen, setAutoListen] = useState(true);
  const [speechRate, setSpeechRate] = useState(0.95);
  const [voiceLang, setVoiceLang] = useState<VoiceLang>("en-IN");
  const [voiceMode, setVoiceMode] = useState(false);
  const [isStandby, setIsStandby] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [status, setStatus] = useState("Always-On Wake Word Ready");
  const [ready, setReady] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<"none" | "left" | "right">(
    "none"
  );
  const [isCompact, setIsCompact] = useState(false);
  const [greeting, setGreeting] = useState("Welcome Sir");

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const isListeningRef = useRef(false);
  const restartTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const cachedVoicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const micUnlockedRef = useRef(false);

  const voiceModeRef = useRef(false);
  const voiceOnRef = useRef(true);
  const alwaysOnWakeRef = useRef(true);
  const autoListenRef = useRef(true);
  const isStandbyRef = useRef(false);
  const loadingRef = useRef(false);
  const speakingRef = useRef(false);
  const speechRateRef = useRef(0.95);
  const voiceLangRef = useRef<VoiceLang>("en-IN");
  const activeIdRef = useRef("");
  const sessionsRef = useRef<ChatSession[]>([]);
  const startListeningRef = useRef<() => void>(() => {});
  const sendMessageRef = useRef<(text: string) => Promise<void>>(
    async () => {}
  );

  sessionsRef.current = sessions;
  activeIdRef.current = activeId;
  voiceOnRef.current = voiceOn;
  alwaysOnWakeRef.current = alwaysOnWake;
  autoListenRef.current = autoListen;
  isStandbyRef.current = isStandby;
  loadingRef.current = loading;
  speakingRef.current = speaking;
  speechRateRef.current = speechRate;
  voiceLangRef.current = voiceLang;

  const activeChat = useMemo(
    () => sessions.find((chat) => chat.id === activeId),
    [sessions, activeId]
  );
  const messages = useMemo(
    () => activeChat?.messages ?? [createWelcomeMessage()],
    [activeChat]
  );

  /* Viewport & Escape key listener */
  useEffect(() => {
    setGreeting(getTimeGreeting());
    const updateViewport = () => {
      setIsCompact(window.innerWidth <= 1040 || window.innerHeight <= 600);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobilePanel("none");
      }
    };
    updateViewport();
    window.addEventListener("resize", updateViewport);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("resize", updateViewport);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  /* Preload & cache SpeechSynthesis voices */
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const loadVoices = () => {
      cachedVoicesRef.current = window.speechSynthesis.getVoices();
    };
    loadVoices();
    window.speechSynthesis.addEventListener?.("voiceschanged", loadVoices);
    return () => {
      window.speechSynthesis.removeEventListener?.("voiceschanged", loadVoices);
    };
  }, []);

  /* Hydrate sessions & schedule from localStorage once */
  useEffect(() => {
    let savedSessions: ChatSession[] = [];
    let savedActiveId = "";

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          savedSessions = parsed
            .filter(
              (c): c is ChatSession =>
                Boolean(c) &&
                typeof c.id === "string" &&
                typeof c.title === "string" &&
                Array.isArray(c.messages)
            )
            .map((c) => ({
              id: c.id,
              title: c.title,
              updatedAt:
                typeof c.updatedAt === "number" ? c.updatedAt : Date.now(),
              messages: c.messages.map((m) => ({
                id: typeof m.id === "string" ? m.id : makeId(),
                role: m.role === "user" ? "user" : "assistant",
                text: typeof m.text === "string" ? m.text : "",
                ts: typeof m.ts === "number" ? m.ts : Date.now(),
              })),
            }));
        }
      }
      savedActiveId = localStorage.getItem(ACTIVE_KEY) || "";
    } catch {
      savedSessions = [];
    }

    if (savedSessions.length === 0) {
      const firstChat = makeChat();
      savedSessions = [firstChat];
      savedActiveId = firstChat.id;
    }

    if (!savedSessions.some((c) => c.id === savedActiveId)) {
      savedActiveId = savedSessions[0].id;
    }

    try {
      const rawSched = localStorage.getItem(SCHEDULE_KEY);
      if (rawSched) {
        const parsed = JSON.parse(rawSched);
        if (Array.isArray(parsed)) setSchedule(parsed);
      }
    } catch {}

    setSessions(savedSessions);
    setActiveId(savedActiveId);
    setReady(true);

    return () => {
      voiceModeRef.current = false;
      alwaysOnWakeRef.current = false;
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
      }
      abortRef.current?.abort();
      try {
        recognitionRef.current?.abort?.();
        recognitionRef.current?.stop();
      } catch {}
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  /* Debounced localStorage sync */
  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
        localStorage.setItem(ACTIVE_KEY, activeId);
      } catch {}
    }, 300);

    return () => window.clearTimeout(timer);
  }, [sessions, activeId, ready]);

  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(SCHEDULE_KEY, JSON.stringify(schedule));
    } catch {}
  }, [schedule, ready]);

  /* Smooth scroll to latest message */
  useEffect(() => {
    if (!voiceMode) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages.length, loading, voiceMode]);

  /* Stop speech when muted */
  useEffect(() => {
    if (
      !voiceOn &&
      typeof window !== "undefined" &&
      "speechSynthesis" in window
    ) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
    }
  }, [voiceOn]);

  /* Unlock continuous background listening on first user interaction */
  useEffect(() => {
    if (!ready) return;
    const unlockMic = () => {
      if (micUnlockedRef.current) return;
      micUnlockedRef.current = true;
      if (alwaysOnWakeRef.current && !isListeningRef.current) {
        startListeningRef.current();
      }
    };
    window.addEventListener("pointerdown", unlockMic, { once: true });
    return () => window.removeEventListener("pointerdown", unlockMic);
  }, [ready]);

  const scheduleRestartListening = useCallback((delayMs = 450) => {
    if (restartTimerRef.current) {
      window.clearTimeout(restartTimerRef.current);
    }
    restartTimerRef.current = window.setTimeout(() => {
      if (
        (alwaysOnWakeRef.current ||
          voiceModeRef.current ||
          isStandbyRef.current) &&
        !isListeningRef.current &&
        !loadingRef.current &&
        !speakingRef.current
      ) {
        startListeningRef.current();
      }
    }, delayMs);
  }, []);

  const stopRecognition = useCallback(() => {
    if (restartTimerRef.current) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    try {
      recognitionRef.current?.abort?.();
      recognitionRef.current?.stop();
    } catch {}
    recognitionRef.current = null;
    isListeningRef.current = false;
    setListening(false);
  }, []);

  /* Atomic chat-specific message appender */
  const appendToChat = useCallback(
    (targetChatId: string, newMessages: Message[]) => {
      setSessions((prev) =>
        prev.map((chat) => {
          if (chat.id !== targetChatId) return chat;
          const nextMessages = [...chat.messages, ...newMessages];
          const firstUser = nextMessages.find((m) => m.role === "user");
          const nextTitle =
            chat.title === "New chat" && firstUser
              ? firstUser.text.slice(0, 34) +
                (firstUser.text.length > 34 ? "…" : "")
              : chat.title;

          return {
            ...chat,
            title: nextTitle,
            messages: nextMessages,
            updatedAt: Date.now(),
          };
        })
      );
    },
    []
  );

  const speak = useCallback(
    (text: string) => {
      if (
        !voiceOnRef.current ||
        typeof window === "undefined" ||
        !("speechSynthesis" in window)
      ) {
        if (alwaysOnWakeRef.current || voiceModeRef.current) {
          scheduleRestartListening(350);
        }
        return;
      }

      const spokenText = cleanTextForSpeech(text);
      if (!spokenText) return;

      // Pause recognition while JARVIS speaks so it does not hear itself
      stopRecognition();
      window.speechSynthesis.cancel();

      const utterance = new SpeechSynthesisUtterance(spokenText);
      const voices =
        cachedVoicesRef.current.length > 0
          ? cachedVoicesRef.current
          : window.speechSynthesis.getVoices();

      const preferred = selectPreferredVoice(voices, voiceLangRef.current);
      if (preferred) {
        utterance.voice = preferred;
        utterance.lang = preferred.lang;
      } else {
        utterance.lang = voiceLangRef.current;
      }

      utterance.rate = speechRateRef.current;
      utterance.pitch = 0.88;
      utterance.volume = 1;

      utterance.onstart = () => {
        setSpeaking(true);
        setStatus("J.A.R.V.I.S speaking...");
      };
      utterance.onend = () => {
        setSpeaking(false);
        setStatus(
          isStandbyRef.current
            ? 'Standby · Say "Jarvis" to open'
            : alwaysOnWakeRef.current
            ? 'Listening for "Jarvis"...'
            : "JARVIS ready"
        );
        if (
          alwaysOnWakeRef.current ||
          (voiceModeRef.current && autoListenRef.current) ||
          isStandbyRef.current
        ) {
          scheduleRestartListening(350);
        }
      };
      utterance.onerror = () => {
        setSpeaking(false);
        setStatus("JARVIS ready");
        if (alwaysOnWakeRef.current || voiceModeRef.current) {
          scheduleRestartListening(500);
        }
      };

      window.speechSynthesis.speak(utterance);
    },
    [stopRecognition, scheduleRestartListening]
  );

  const enterStandbyMode = useCallback(
    (announce = true) => {
      abortRef.current?.abort();
      setLoading(false);
      setIsStandby(true);
      isStandbyRef.current = true;
      setMobilePanel("none");
      setStatus('Standby · Say "Jarvis" to open');
      if (announce && voiceOnRef.current) {
        speak('Standing by, Sir. Say "Jarvis" whenever you need me.');
      } else {
        scheduleRestartListening(300);
      }
    },
    [speak, scheduleRestartListening]
  );

  const wakeFromStandby = useCallback(
    (followUpCommand?: string) => {
      setIsStandby(false);
      isStandbyRef.current = false;
      setStatus("JARVIS online");

      const cleanedCommand = followUpCommand?.trim();
      if (cleanedCommand) {
        void sendMessageRef.current(cleanedCommand);
      } else {
        const reply = "Online and ready, Sir. How can I help?";
        appendToChat(activeIdRef.current, [
          { id: makeId(), role: "assistant", text: reply, ts: Date.now() },
        ]);
        if (voiceOnRef.current) {
          speak(reply);
        } else {
          scheduleRestartListening(350);
        }
      }
    },
    [appendToChat, speak, scheduleRestartListening]
  );

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setStatus("Generation stopped");
  }, []);

  const newChat = useCallback(() => {
    abortRef.current?.abort();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
    }

    const chat = makeChat();
    setMobilePanel("none");
    setSessions((prev) => [chat, ...prev]);
    setActiveId(chat.id);
    setLoading(false);
    setStatus("New chat ready");
  }, []);

  const selectChat = useCallback((id: string) => {
    abortRef.current?.abort();
    setMobilePanel("none");
    setActiveId(id);
    setLoading(false);
    setStatus("JARVIS ready");
  }, []);

  const deleteChat = useCallback((id: string) => {
    setSessions((prev) => {
      const remaining = prev.filter((c) => c.id !== id);
      if (remaining.length === 0) {
        const fresh = makeChat();
        setActiveId(fresh.id);
        return [fresh];
      }
      if (activeIdRef.current === id) {
        setActiveId(remaining[0].id);
      }
      return remaining;
    });
  }, []);

  const clearCurrentChat = useCallback(() => {
    const targetId = activeIdRef.current;
    setSessions((prev) =>
      prev.map((c) =>
        c.id === targetId
          ? {
              ...c,
              title: "New chat",
              messages: [createWelcomeMessage()],
              updatedAt: Date.now(),
            }
          : c
      )
    );
    setStatus("Conversation cleared");
  }, []);

  const exportCurrentChat = useCallback(() => {
    const chat = sessionsRef.current.find((c) => c.id === activeIdRef.current);
    if (!chat) return;
    const content = chat.messages
      .map(
        (m) =>
          `[${new Date(m.ts).toLocaleTimeString()}] ${
            m.role === "user" ? "YOU" : "JARVIS"
          }: ${m.text}`
      )
      .join("\n\n");

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `jarvis-chat-${chat.title.replace(/[^a-z0-9]/gi, "_")}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    setStatus("Chat exported");
  }, []);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const prompt = rawText.trim();
      if (!prompt || loadingRef.current) return;

      const targetChatId = activeIdRef.current;
      const currentChat = sessionsRef.current.find(
        (c) => c.id === targetChatId
      );
      const baseHistory = currentChat?.messages ?? [];

      setStatus("JARVIS processing...");

      /* Close / Sleep JARVIS command (keeps always-on wake word active) */
      if (SLEEP_COMMAND_REGEX.test(prompt)) {
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
        ]);
        enterStandbyMode(true);
        return;
      }

      if (/^(voice off|stop voice|mute voice)$/i.test(prompt)) {
        stopRecognition();
        setAlwaysOnWake(false);
        alwaysOnWakeRef.current = false;
        setVoiceMode(false);
        voiceModeRef.current = false;
        setStatus("Chat mode ready");
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
          {
            id: makeId(),
            role: "assistant",
            text: "Always-on voice off. Chat mode ready.",
            ts: Date.now(),
          },
        ]);
        return;
      }

      if (/^(voice on|start voice|always on)$/i.test(prompt)) {
        setAlwaysOnWake(true);
        alwaysOnWakeRef.current = true;
        setVoiceMode(true);
        voiceModeRef.current = true;
        setStatus("Always-On Voice Active");
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
          {
            id: makeId(),
            role: "assistant",
            text: 'Always-on mode active. Say "Jarvis" anytime.',
            ts: Date.now(),
          },
        ]);
        scheduleRestartListening(250);
        return;
      }

      if (/^(clear chat|new chat)$/i.test(prompt)) {
        newChat();
        return;
      }

      /* Quick voice/text reminder command */
      const remindMatch = prompt.match(/^remind me (?:to )?(.+)$/i);
      if (remindMatch) {
        const title = remindMatch[1].trim();
        setSchedule((prev) => [
          {
            id: makeId(),
            title,
            time: new Date().toLocaleTimeString("en-IN", {
              hour: "numeric",
              minute: "2-digit",
              hour12: true,
            }),
            kind: "reminder",
            done: false,
          },
          ...prev,
        ]);
        const reply = `Reminder added: "${title}".`;
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
          { id: makeId(), role: "assistant", text: reply, ts: Date.now() },
        ]);
        setStatus("Reminder saved");
        if (voiceOnRef.current) speak(reply);
        return;
      }

      const utilityReply = getUtilityReply(prompt);
      if (utilityReply) {
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
          {
            id: makeId(),
            role: "assistant",
            text: utilityReply,
            ts: Date.now(),
          },
        ]);
        setStatus("JARVIS ready");
        if (voiceOnRef.current) speak(utilityReply);
        return;
      }

      const cmd = runOpenCommand(prompt);
      if (cmd.handled) {
        appendToChat(targetChatId, [
          { id: makeId(), role: "user", text: prompt, ts: Date.now() },
          { id: makeId(), role: "assistant", text: cmd.reply, ts: Date.now() },
        ]);
        setStatus(cmd.status || "JARVIS ready");
        if (voiceOnRef.current) speak(cmd.reply);
        return;
      }

      const userMsg: Message = {
        id: makeId(),
        role: "user",
        text: prompt,
        ts: Date.now(),
      };
      appendToChat(targetChatId, [userMsg]);

      const historyPayload = [...baseHistory, userMsg]
        .slice(-MAX_HISTORY_TO_API)
        .map((item) => ({
          role: item.role,
          content: item.text,
        }));

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);

      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            message: prompt,
            history: historyPayload,
            chatId: targetChatId,
          }),
        });

        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || "JARVIS API error");
        }

        const reply =
          data.reply ||
          data.response ||
          data.text ||
          "JARVIS couldn't generate a reply.";

        appendToChat(targetChatId, [
          { id: makeId(), role: "assistant", text: reply, ts: Date.now() },
        ]);
        setStatus("JARVIS ready");

        if (voiceOnRef.current) {
          speak(reply);
        } else if (alwaysOnWakeRef.current || voiceModeRef.current) {
          scheduleRestartListening(400);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        const errorText =
          err instanceof Error ? err.message : "Something went wrong.";
        appendToChat(targetChatId, [
          {
            id: makeId(),
            role: "assistant",
            text: `JARVIS error: ${errorText}`,
            ts: Date.now(),
          },
        ]);
        setStatus("Connection error");
        if (alwaysOnWakeRef.current || voiceModeRef.current) {
          scheduleRestartListening(600);
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setLoading(false);
        }
      }
    },
    [
      appendToChat,
      enterStandbyMode,
      newChat,
      scheduleRestartListening,
      speak,
      stopRecognition,
    ]
  );

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  const startListening = useCallback(() => {
    if (
      typeof window === "undefined" ||
      isListeningRef.current ||
      loadingRef.current ||
      speakingRef.current
    ) {
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const SpeechRecognitionAPI =
      win.SpeechRecognition || win.webkitSpeechRecognition;

    if (!SpeechRecognitionAPI) {
      setStatus("Speech recognition not supported. Use Chrome/Edge.");
      return;
    }

    try {
      const recognition = new SpeechRecognitionAPI();
      recognition.lang = voiceLangRef.current;
      // Keep the recognition session open; onend still restarts it if Chrome stops it.
      recognition.continuous = true;
      recognition.interimResults = true;

      recognition.onstart = () => {
        isListeningRef.current = true;
        setListening(true);
        setLiveTranscript("");
        setStatus(
          isStandbyRef.current
            ? 'Standby · Listening for "Jarvis"...'
            : alwaysOnWakeRef.current
            ? 'Listening for "Jarvis"...'
            : "Listening..."
        );
      };

      recognition.onresult = (event) => {
        if (!event.results) return;
        let interim = "";
        let finalText = "";

        for (let i = event.resultIndex ?? 0; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res?.[0]?.transcript || "";
          if (res?.isFinal) {
            finalText += text;
          } else {
            interim += text;
          }
        }

        if (interim) {
          setLiveTranscript(interim.trim());
        }

        const spoken = finalText.trim();
        if (!spoken) return;

        setLiveTranscript("");
        isListeningRef.current = false;
        setListening(false);

        const wakeMatch = spoken.match(WAKE_WORD_REGEX);

        // If in Standby/Closed mode, ONLY wake up when "Jarvis" is spoken
        if (isStandbyRef.current) {
          if (wakeMatch) {
            wakeFromStandby(wakeMatch[1]);
          } else {
            scheduleRestartListening(250);
          }
          return;
        }

        // If wake word was spoken (e.g. "Jarvis open YouTube" or just "Jarvis")
        if (wakeMatch) {
          const commandAfterWake = wakeMatch[1]?.trim();
          if (commandAfterWake) {
            void sendMessageRef.current(commandAfterWake);
          } else {
            const ack = "Yes Sir, I'm listening.";
            setStatus("JARVIS active · Speak command");
            if (voiceOnRef.current) {
              speak(ack);
            } else {
              scheduleRestartListening(250);
            }
          }
          return;
        }

        // Direct command when not in standby
        void sendMessageRef.current(spoken);
      };

      recognition.onerror = (event) => {
        isListeningRef.current = false;
        setListening(false);
        setLiveTranscript("");

        if (event?.error === "not-allowed") {
          setAlwaysOnWake(false);
          alwaysOnWakeRef.current = false;
          setStatus("Microphone permission denied.");
          return;
        }

        if (
          alwaysOnWakeRef.current ||
          voiceModeRef.current ||
          isStandbyRef.current
        ) {
          scheduleRestartListening(event?.error === "no-speech" ? 250 : 700);
        } else {
          setStatus("Voice input ready.");
        }
      };

      recognition.onend = () => {
        isListeningRef.current = false;
        setListening(false);
        setLiveTranscript("");

        if (
          (alwaysOnWakeRef.current ||
            voiceModeRef.current ||
            isStandbyRef.current) &&
          !loadingRef.current &&
          !speakingRef.current
        ) {
          scheduleRestartListening(250);
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      isListeningRef.current = false;
      setListening(false);
      setStatus("Tap mic to enable Always-On voice.");
    }
  }, [scheduleRestartListening, speak, wakeFromStandby]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  const toggleVoiceMode = useCallback(() => {
    setVoiceMode((prev) => {
      const next = !prev;
      voiceModeRef.current = next;
      if (next) {
        setStatus("Orb HUD Active");
        if (!isListeningRef.current) {
          scheduleRestartListening(200);
        }
      } else {
        setStatus(
          alwaysOnWakeRef.current
            ? 'Listening for "Jarvis"...'
            : "Chat mode ready"
        );
      }
      return next;
    });
  }, [scheduleRestartListening]);

  const toggleAlwaysOnWake = useCallback(() => {
    setAlwaysOnWake((prev) => {
      const next = !prev;
      alwaysOnWakeRef.current = next;
      if (next) {
        setStatus('Always-On Wake Word ON · Say "Jarvis"');
        scheduleRestartListening(200);
      } else {
        stopRecognition();
        setStatus("Always-On Wake Word OFF");
      }
      return next;
    });
  }, [scheduleRestartListening, stopRecognition]);

  const addScheduleItem = (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title) return;
    setSchedule((prev) => [
      {
        id: makeId(),
        title,
        time: new Date().toLocaleTimeString("en-IN", {
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        }),
        kind: "event",
        done: false,
      },
      ...prev,
    ]);
    setNewTaskTitle("");
  };

  const toggleScheduleDone = (id: string) => {
    setSchedule((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, done: !item.done } : item
      )
    );
  };

  const removeScheduleItem = (id: string) => {
    setSchedule((prev) => prev.filter((item) => item.id !== id));
  };

  const cycleSpeechRate = () => {
    setSpeechRate((r) => (r === 0.95 ? 1.15 : r === 1.15 ? 0.8 : 0.95));
  };

  const cycleVoiceLang = () => {
    setVoiceLang((l) =>
      l === "en-IN" ? "en-GB" : l === "en-GB" ? "en-US" : "en-IN"
    );
  };

  const isFreshWelcome =
    messages.length === 1 && messages[0].role === "assistant";

  return (
    <div style={s.hudShell}>
      <style>{`
        @keyframes jarvisPulse {
          0%, 100% { transform: scale(1); opacity: 0.85; }
          50% { transform: scale(1.04); opacity: 1; }
        }

        @keyframes jarvisSpinSlow {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }

        .jarvis-scroll::-webkit-scrollbar {
          width: 5px;
          height: 5px;
        }

        .jarvis-scroll::-webkit-scrollbar-track {
          background: transparent;
        }

        .jarvis-scroll::-webkit-scrollbar-thumb {
          background: #1c324a;
          border-radius: 99px;
        }

        .jarvis-ring-spin {
          animation: jarvisSpinSlow 24s linear infinite;
          will-change: transform;
        }

        .jarvis-ring-pulse {
          animation: jarvisPulse 3.6s ease-in-out infinite;
          will-change: transform, opacity;
        }

        @media (max-width: 600px) {
          .jarvis-topbar {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) auto !important;
            gap: 8px !important;
            padding: 8px 10px !important;
          }

          .jarvis-topbar > div:first-child {
            grid-column: 1;
            grid-row: 1;
          }

          .jarvis-topbar > div:last-child {
            grid-column: 2;
            grid-row: 1;
          }

          .jarvis-topbar > .jarvis-clock {
            grid-column: 1 / -1;
            grid-row: 2;
            width: 100%;
            white-space: nowrap;
            text-align: center;
          }

          .jarvis-clock span {
            white-space: nowrap;
          }
        }
      `}</style>

      {/* STANDBY / CLOSED OVERLAY (Always-On Wake Word stays active) */}
      {isStandby && (
        <div style={s.standbyOverlay}>
          <JarvisOrb />
          <div
            style={{
              color: "#26dfff",
              fontSize: 22,
              fontWeight: 800,
              letterSpacing: 4,
            }}
          >
            J.A.R.V.I.S STANDBY
          </div>
          <div style={{ color: "#7896b2", fontSize: 13, maxWidth: 360 }}>
            AI HUD closed in low-power standby. Always-on wake word is active —
            say <strong style={{ color: "#26dfff" }}>&ldquo;Jarvis&rdquo;</strong>{" "}
            to open anytime.
          </div>
          {liveTranscript && (
            <div style={{ color: "#8ddfff", fontSize: 12 }}>
              Heard: &ldquo;{liveTranscript}&rdquo;
            </div>
          )}
          <button
            type="button"
            style={s.wakePillBtn}
            onClick={() => wakeFromStandby()}
          >
            WAKE J.A.R.V.I.S
          </button>
        </div>
      )}

      {/* TOP HUD BAR */}
      <header className="jarvis-topbar" style={s.topBar}>
        <div style={s.topLeft}>
          {isCompact && (
            <button
              type="button"
              style={s.mobileNavBtn}
              onClick={() =>
                setMobilePanel((p) => (p === "left" ? "none" : "left"))
              }
              title="System & AI Config"
            >
              ☰
            </button>
          )}
          <span style={s.brandHud}>J.A.R.V.I.S</span>
          <span
            style={{
              ...s.onlineOrb,
              background: loading
                ? "#ffbe3b"
                : listening
                ? "#26dfff"
                : "#1ef08a",
              boxShadow: loading
                ? "0 0 10px #ffbe3b"
                : listening
                ? "0 0 10px #26dfff"
                : "0 0 10px #1ef08a",
            }}
            title={status}
          />
          <button
            type="button"
            onClick={toggleAlwaysOnWake}
            style={{
              ...s.wakeBadge,
              borderColor: alwaysOnWake ? "#26dfff" : "#29445b",
              color: alwaysOnWake ? "#26dfff" : "#6c829e",
            }}
            title='Toggle Always-On "Jarvis" Wake Listener'
          >
            {alwaysOnWake ? "WAKE: ON" : "WAKE: OFF"}
          </button>
        </div>

        <LiveClock />

        <div style={s.topRight}>
          <WeatherChip />
          <BatteryIndicator />
          <button
            type="button"
            style={s.mobileNavBtn}
            onClick={() => enterStandbyMode(true)}
            title='Close to Standby (Say "Jarvis" to reopen)'
          >
            ⏻
          </button>
          {isCompact && (
            <button
              type="button"
              style={s.mobileNavBtn}
              onClick={() =>
                setMobilePanel((p) => (p === "right" ? "none" : "right"))
              }
              title="Conversations & Schedule"
            >
              ☷
            </button>
          )}
        </div>
      </header>

      {/* BODY GRID */}
      <div
        style={{
          ...s.bodyGrid,
          gridTemplateColumns: isCompact
            ? "minmax(0, 1fr)"
            : "280px minmax(0, 1fr) 280px",
          width: "100%",
          boxSizing: "border-box",
        }}
      >
        {isCompact && mobilePanel !== "none" && (
          <div
            onClick={() => setMobilePanel("none")}
            style={{
              position: "fixed",
              top: 58,
              left: 0,
              right: 0,
              bottom: 0,
              background: "rgba(0,0,0,0.45)",
              zIndex: 39,
            }}
          />
        )}

        {/* LEFT SIDEBAR */}
        <aside
          className="jarvis-scroll"
          style={{
            ...s.sidePanel,
            ...(isCompact
              ? {
                  display: mobilePanel === "left" ? "flex" : "none",
                  position: "fixed",
                  top: 58,
                  bottom: 0,
                  left: 0,
                  zIndex: 40,
                  width: 280,
                  padding: 10,
                  background: "#07111f",
                  borderRight: "1px solid #19334b",
                }
              : {}),
          }}
        >
          <div style={s.panelCard}>
            <div style={s.greetingHeader}>
              <div>
                <div style={s.greetingTitle}>{greeting}</div>
                <div style={s.greetingSub}>
                  Welcome! How can I help you today?
                </div>
              </div>
              {isCompact && (
                <button
                  type="button"
                  style={s.closeDrawerBtn}
                  onClick={() => setMobilePanel("none")}
                >
                  ×
                </button>
              )}
            </div>

            <SystemTelemetry />

            <div style={s.configBox}>
              <div style={s.sectionLabel}>AI CONFIGURATION</div>

              <div style={s.configRow}>
                <span style={s.configKey}>AI Engine</span>
                <span style={s.configValCyan}>GROQ / API</span>
              </div>

              <button
                type="button"
                style={s.configBtnRow}
                onClick={toggleAlwaysOnWake}
              >
                <span style={s.configKey}>Always-On Wake</span>
                <span
                  style={{
                    ...s.configValCyan,
                    color: alwaysOnWake ? "#26dfff" : "#6c829e",
                  }}
                >
                  {alwaysOnWake ? '"Jarvis" · ON' : "OFF"}
                </span>
              </button>

              <button
                type="button"
                style={s.configBtnRow}
                onClick={() => setAutoListen((v) => !v)}
              >
                <span style={s.configKey}>Auto-Listen</span>
                <span
                  style={{
                    ...s.configValCyan,
                    color: autoListen ? "#26dfff" : "#6c829e",
                  }}
                >
                  {autoListen ? "Continuous" : "Manual"}
                </span>
              </button>

              <button
                type="button"
                style={s.configBtnRow}
                onClick={cycleVoiceLang}
              >
                <span style={s.configKey}>Language</span>
                <span style={s.configValCyan}>{voiceLang}</span>
              </button>

              <button
                type="button"
                style={s.configBtnRow}
                onClick={() => setVoiceOn((v) => !v)}
              >
                <span style={s.configKey}>Voice Output</span>
                <span
                  style={{
                    ...s.configValCyan,
                    color: voiceOn ? "#26dfff" : "#6c829e",
                  }}
                >
                  {voiceOn ? "Male · ON" : "Muted"}
                </span>
              </button>

              <button
                type="button"
                style={s.configBtnRow}
                onClick={cycleSpeechRate}
              >
                <span style={s.configKey}>Speech Speed</span>
                <span style={s.configValCyan}>{speechRate}x</span>
              </button>

              <button
                type="button"
                style={{ ...s.configBtnRow, borderBottom: "none" }}
                onClick={() => enterStandbyMode(true)}
              >
                <span style={s.configKey}>Sleep Mode</span>
                <span style={{ ...s.configValCyan, color: "#ffbe3b" }}>
                  Close AI ⏻
                </span>
              </button>
            </div>
          </div>
        </aside>

        {/* MAIN CHAT / ORB PANEL */}
        <main
          style={{
            minWidth: 0,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            background: "#091827",
            border: "1px solid #1b3850",
            borderRadius: 14,
            overflow: "hidden",
            gridColumn: isCompact ? "1 / -1" : "auto",
          }}
        >
          <div
            style={{
              padding: "14px 16px",
              borderBottom: "1px solid #1b3850",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
            }}
          >
            <div>
              <div style={{ color: "#26dfff", fontWeight: 800 }}>
                J.A.R.V.I.S NEURAL HUD
              </div>
              <div style={{ color: "#7896b2", fontSize: 11 }}>
                {liveTranscript ? `Hearing: "${liveTranscript}"` : status}
              </div>
            </div>

            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                style={s.mobileNavBtn}
                onClick={toggleVoiceMode}
                title={voiceMode ? "Switch to Chat View" : "Switch to Orb View"}
              >
                {voiceMode ? "💬" : "◎"}
              </button>
              <button
                type="button"
                style={s.mobileNavBtn}
                onClick={clearCurrentChat}
                title="Clear conversation"
              >
                ↻
              </button>
            </div>
          </div>

          {voiceMode ? (
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 16,
                padding: 20,
                textAlign: "center",
              }}
            >
              <JarvisOrb />
              <div
                style={{
                  color: "#26dfff",
                  fontSize: 15,
                  fontWeight: 700,
                  letterSpacing: 1.5,
                }}
              >
                {speaking
                  ? "SPEAKING..."
                  : listening
                  ? 'LISTENING FOR "JARVIS" OR COMMAND...'
                  : status.toUpperCase()}
              </div>
              {liveTranscript && (
                <div
                  style={{
                    color: "#d9eaff",
                    fontSize: 14,
                    maxWidth: 460,
                    padding: "8px 14px",
                    borderRadius: 10,
                    background: "#10243a",
                    border: "1px solid #21445e",
                  }}
                >
                  &ldquo;{liveTranscript}&rdquo;
                </div>
              )}
              {messages.length > 0 && (
                <div
                  style={{
                    color: "#8ba9c2",
                    fontSize: 12,
                    maxWidth: 500,
                    lineHeight: 1.5,
                  }}
                >
                  Last reply: {messages[messages.length - 1].text}
                </div>
              )}
            </div>
          ) : (
            <>
              {isFreshWelcome && (
                <div
                  style={{
                    padding: "18px 12px",
                    textAlign: "center",
                    borderBottom: "1px solid #183047",
                  }}
                >
                  <div
                    style={{
                      color: "#26dfff",
                      fontSize: 23,
                      fontWeight: 800,
                    }}
                  >
                    {greeting}
                  </div>
                  <div
                    style={{
                      color: "#7896b2",
                      fontSize: 12,
                      marginTop: 6,
                    }}
                  >
                    I&apos;m J.A.R.V.I.S. Say &ldquo;Jarvis&rdquo; anytime or
                    type below.
                  </div>
                </div>
              )}

              <div
                className="jarvis-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: "auto",
                  padding: "12px 14px",
                }}
              >
                {messages.map((message) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    onSpeak={speak}
                  />
                ))}

                {loading && (
                  <div
                    style={{
                      color: "#26dfff",
                      padding: 12,
                      fontSize: 13,
                    }}
                  >
                    J.A.R.V.I.S is thinking...
                  </div>
                )}

                <div ref={bottomRef} />
              </div>
            </>
          )}

          <ChatComposer
            loading={loading}
            listening={listening}
            voiceMode={voiceMode}
            onSend={sendMessage}
            onStop={stopGeneration}
            onMic={() => {
              micUnlockedRef.current = true;
              startListening();
            }}
            onToggleVoiceMode={toggleVoiceMode}
          />
        </main>

        {/* RIGHT SIDEBAR */}
        <aside
          className="jarvis-scroll"
          style={{
            ...s.sidePanel,
            ...(isCompact
              ? {
                  display: mobilePanel === "right" ? "flex" : "none",
                  position: "fixed",
                  top: 58,
                  bottom: 0,
                  right: 0,
                  zIndex: 40,
                  width: "min(280px, 85vw)",
                  padding: 10,
                  background: "#07111f",
                  borderLeft: "1px solid #19334b",
                }
              : {}),
          }}
        >
          <div style={s.panelCard}>
            <div style={s.greetingHeader}>
              <div style={s.sectionLabel}>CHAT HISTORY</div>

              {isCompact && (
                <button
                  type="button"
                  style={s.closeDrawerBtn}
                  onClick={() => setMobilePanel("none")}
                >
                  ×
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={newChat}
              style={{
                width: "100%",
                padding: 11,
                background: "#123c50",
                border: "1px solid #26dfff",
                borderRadius: 9,
                color: "#26dfff",
                fontWeight: 700,
                cursor: "pointer",
                marginBottom: 12,
              }}
            >
              + New Chat
            </button>

            {sessions.map((chat) => (
              <SessionRow
                key={chat.id}
                chat={chat}
                isActive={chat.id === activeId}
                onSelect={selectChat}
                onDelete={deleteChat}
              />
            ))}

            <button
              type="button"
              onClick={exportCurrentChat}
              style={{
                ...s.configBtnRow,
                color: "#26dfff",
                marginTop: 10,
                borderBottom: "none",
              }}
            >
              Export Chat ↓
            </button>
          </div>

          <div style={s.panelCard}>
            <div style={s.sectionLabel}>SCHEDULE & REMINDERS</div>

            <form onSubmit={addScheduleItem}>
              <input
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                placeholder="Add a task..."
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: 11,
                  background: "#081523",
                  border: "1px solid #31536b",
                  borderRadius: 8,
                  color: "#e2f4ff",
                  outline: "none",
                  marginBottom: 8,
                }}
              />

              <button
                type="submit"
                style={{
                  width: "100%",
                  padding: 10,
                  background: "#087eaa",
                  border: "1px solid #26dfff",
                  borderRadius: 8,
                  color: "#fff",
                  cursor: "pointer",
                }}
              >
                + Add Reminder
              </button>
            </form>

            <div style={{ marginTop: 12 }}>
              {schedule.length === 0 ? (
                <div style={{ color: "#7896b2", fontSize: 12 }}>
                  No reminders yet.
                </div>
              ) : (
                schedule.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      padding: "9px 0",
                      borderBottom: "1px solid #183047",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(item.done)}
                      onChange={() => toggleScheduleDone(item.id)}
                    />

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          color: item.done ? "#7896b2" : "#d9eaff",
                          textDecoration: item.done ? "line-through" : "none",
                          fontSize: 12,
                          overflowWrap: "anywhere",
                        }}
                      >
                        {item.title}
                      </div>
                      <div style={{ color: "#7896b2", fontSize: 10 }}>
                        {item.kind} · {item.time}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => removeScheduleItem(item.id)}
                      style={s.deleteButton}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
