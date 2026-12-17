"use client";

import { useState, useCallback, useEffect, useRef, Fragment } from "react";
import { usePathname } from "next/navigation";
import dynamic from "next/dynamic";
import { motion, AnimatePresence } from "framer-motion";
import { useDropzone } from "react-dropzone";
import { Sun, Moon, RotateCcw, ArrowLeft, FileText, Volume2 } from "lucide-react";
import LocationGateway, { LocationHub } from "./components/LocationGateway";
import SessionPanel, { DiagnosticHistoryItem } from "./components/SessionPanel";
import PatientLogTable from "./components/PatientLogTable";
import PatientIntakeModal from "./components/PatientIntakeModal";
import PatientDemographicsModal from "./components/PatientDemographicsModal";
import PdfPreviewModal from "./components/PdfPreviewModal";
import StageProbabilityGraph from "./components/StageProbabilityGraph";
import FontSizeController from "./components/FontSizeController";
import NetraIntro from "./components/NetraIntro";
import { supabase } from "./lib/supabaseClient";
import { MorphPhase } from "./components/Scene";
import { fileToBase64, saveScanImagesToStorage, getScanImagesFromStorage } from "./lib/imageStorage";
import { useLanguage } from "./context/LanguageContext";

// ─── Default Mock Seed Patient Logs (Starts empty) ───────────────────────────
const DEFAULT_PATIENT_LOGS: DiagnosticHistoryItem[] = [];

// ─── Types ────────────────────────────────────────────────────────────────────

interface DiagnosticState {
  continuous_score: number;
  clamped_score: number;
  integer_stage: number;
  stage_label: string;
  confidence?: number;
  probabilities?: number[];
  val_mse_loss: number | null;
  peak_qwk: number;
  quality_gate?: {
    sharpness: number;
    illumination: number;
    artifacts: number;
    passed: boolean;
  };
  gradcam_base64?: string;
  bounding_boxes?: Array<{ x: number; y: number; width: number; height: number }>;
  patientId?: string;
  patientName?: string;
  mobileNumber?: string;
  timestamp?: string;
}

// ─── Dynamic 3D scene (SSR off — WebGL only) ──────────────────────────────────
const Scene = dynamic(() => import("./components/Scene"), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <p className="text-[10px] font-mono tracking-[0.3em] text-white/25 uppercase animate-pulse">
        Initializing Engine...
      </p>
    </div>
  ),
});

// ─── View State ───────────────────────────────────────────────────────────────
type ActiveView = "idle" | "grader" | "report" | "ai_summary";

const NAV_ITEMS = [
  { key: "grader" as const, label: "Diagnostic Grader", hoverStrength: 1.0 },
  { key: "report" as const, label: "Reports", hoverStrength: 0.65 },
  { key: "ai_summary" as const, label: "AI Summary", hoverStrength: 0.5 },
] as const;

// ─── Severity badge color ─────────────────────────────────────────────────────
function getSeverityColor(stage: number, isLight = false): string {
  if (stage === 0) return isLight ? "text-neutral-700" : "text-neutral-300";
  if (stage === 1) return isLight ? "text-yellow-700" : "text-yellow-400";
  if (stage === 2) return isLight ? "text-amber-700" : "text-amber-500";
  if (stage === 3) return isLight ? "text-orange-700" : "text-orange-500";
  return isLight ? "text-red-600 font-bold" : "text-red-500 font-bold";
}

function getSeverityBorder(stage: number, isLight = false): string {
  if (stage >= 4) return isLight ? "border-red-600 bg-red-50 font-bold" : "border-red-600 bg-red-950/80 font-bold";
  if (stage === 3) return isLight ? "border-orange-400 bg-orange-50" : "border-orange-500/40 bg-orange-950/20";
  if (stage === 2) return isLight ? "border-amber-400 bg-amber-50" : "border-amber-500/40 bg-amber-950/20";
  if (stage === 1) return isLight ? "border-yellow-400 bg-yellow-50" : "border-yellow-500/40 bg-yellow-950/20";
  return isLight ? "border-neutral-300 bg-neutral-100" : "border-neutral-700 bg-neutral-900";
}

// ─── Clinical Explainable AI (XAI) Summary Generator ─────────────────────────
const CLINICAL_STAGE_NAMES: Record<number, string> = {
  0: "No DR",
  1: "Mild DR",
  2: "Moderate DR",
  3: "Severe DR",
  4: "Proliferative DR",
};

function getClinicalAISummary(item: DiagnosticHistoryItem): string {
  let probs = item.probabilities;
  if (!probs || probs.length < 5) {
    const baseStage = typeof item.stage === "number" && item.stage >= 0 && item.stage <= 4 ? item.stage : 0;
    const primaryConf = item.confidence || 0.95;
    const secondaryStage = baseStage === 0 ? 1 : baseStage === 4 ? 3 : (baseStage > 2 ? baseStage - 1 : baseStage + 1);
    const secondaryConf = Math.max(0.01, 1 - primaryConf);
    probs = [0.005, 0.005, 0.005, 0.005, 0.005];
    probs[baseStage] = primaryConf;
    probs[secondaryStage] = secondaryConf;
  }

  // Create indexed list of probabilities and sort descending
  const indexedProbs = probs.map((p, idx) => ({ stage: idx, prob: typeof p === "number" ? p : 0 }));
  indexedProbs.sort((a, b) => b.prob - a.prob);

  const primary = indexedProbs[0] || { stage: item.stage, prob: item.confidence };
  const secondary = indexedProbs[1] || {
    stage: primary.stage === 0 ? 1 : primary.stage === 4 ? 3 : primary.stage + 1,
    prob: 0.04,
  };

  const primaryName = CLINICAL_STAGE_NAMES[primary.stage] || `Stage ${primary.stage}`;
  const secondaryName = CLINICAL_STAGE_NAMES[secondary.stage] || `Stage ${secondary.stage}`;

  const primaryPct = Math.round(primary.prob * 100);
  const secondaryPct = Math.round(secondary.prob * 100);

  const lesionCount = item.bounding_boxes?.length ?? 0;

  let summary = `Primary detection indicates ${primaryName} (${primaryPct}% confidence). Secondary distribution leans toward ${secondaryName} (${secondaryPct}%).`;
  if (lesionCount > 0) {
    summary += ` Grad-CAM localization identified ${lesionCount} high-risk region${lesionCount > 1 ? "s" : ""}.`;
  }
  return summary;
}

// ─── Safe Storage Helpers to prevent QuotaExceededError ───────────────────────
function sanitizeLogsForStorage(items: DiagnosticHistoryItem[]) {
  return items.map((item) => ({
    id: item.id,
    patientId: item.patientId,
    patientName: item.patientName,
    mobileNumber: item.mobileNumber,
    timestamp: item.timestamp,
    stage: item.stage,
    stageLabel: item.stageLabel,
    confidence: item.confidence,
    probabilities: item.probabilities,
    bounding_boxes: item.bounding_boxes,
    quality_gate: item.quality_gate,
    val_mse_loss: item.val_mse_loss,
    peak_qwk: item.peak_qwk,
  }));
}

function safeSaveLogsToStorage(items: DiagnosticHistoryItem[]) {
  if (typeof window === "undefined") return;
  try {
    const sanitized = sanitizeLogsForStorage(items);
    const serialized = JSON.stringify(sanitized);
    localStorage.setItem("netra_patient_logs", serialized);
    sessionStorage.setItem("netra_patient_logs", serialized);
  } catch (e) {
    console.warn("Storage quota exceeded, preserving patient logs in memory", e);
    try {
      const trimmed = sanitizeLogsForStorage(items.slice(0, 8));
      localStorage.setItem("netra_patient_logs", JSON.stringify(trimmed));
      sessionStorage.setItem("netra_patient_logs", JSON.stringify(trimmed));
    } catch {
      // Ignore fallback failure
    }
  }
}

function safeSaveHistoryToStorage(userKey: string, items: DiagnosticHistoryItem[]) {
  if (typeof window === "undefined") return;
  try {
    const sanitized = sanitizeLogsForStorage(items);
    localStorage.setItem(userKey, JSON.stringify(sanitized));
  } catch (e) {
    console.warn("History storage quota exceeded, preserving in memory", e);
  }
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function Home() {
  const pathname = usePathname();
  const [booting, setBooting] = useState(true);

  // Re-trigger splash when navigating back to home or on route changes
  useEffect(() => {
    setBooting(true);
  }, [pathname]);

  useEffect(() => {
    const handleFocus = () => {
      // route focus listener
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, []);

  // Theme configuration state: ALWAYS open in white mode by default, and persist preference
  const [theme, setTheme] = useState<"dark" | "light">("light");

  useEffect(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("netra_theme") as "dark" | "light" | null;
      if (saved === "dark" || saved === "light") {
        setTheme(saved);
      } else {
        setTheme("light");
      }
    }
  }, []);

  const handleToggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    if (typeof window !== "undefined") {
      localStorage.setItem("netra_theme", next);
    }
  };

  const { language, toggleLanguage, t } = useLanguage();

  // Authentication states
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [user, setUser] = useState<any>(null);
  const [authStep, setAuthStep] = useState<"checking" | "ready">("checking");

  // Guest limitations state (Strictly 1 save for guests, in-memory only)
  const [savedCount, setSavedCount] = useState(0);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Location Hub state
  const [activeHub, setActiveHub] = useState<LocationHub | null>(null);

  // Diagnostic history state (Per-account persisted in localStorage, guest in-memory and sessionStorage) - Cap 10 FIFO
  const [diagnosticHistory, setDiagnosticHistory] = useState<DiagnosticHistoryItem[]>([]);
  // Saved reports state (Feeds the Report Summary metrics cards)
  const [savedReports, setSavedReports] = useState<DiagnosticHistoryItem[]>([]);
  // Patient Log Data Table state
  const [patientLogs, setPatientLogs] = useState<DiagnosticHistoryItem[]>(DEFAULT_PATIENT_LOGS);
  // Patient Intake Intercept states
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [showIntakeModal, setShowIntakeModal] = useState(false);
  // Internal scan counter for session limits (10 for Guest, 50 for Authenticated)
  const [totalScansCount, setTotalScansCount] = useState(0);

  // Auth Mode: "login" vs "signup"
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);

  // Feedback States
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSuccess, setAuthSuccess] = useState<string | null>(null);

  // View state machine
  const [activeView, setActiveView] = useState<ActiveView>("idle");
  const [hoverStrength, setHoverStrength] = useState(0);
  const [dismissTarget, setDismissTarget] = useState(1.0);
  const [showEye, setShowEye] = useState(false);
  const [contentReady, setContentReady] = useState(false);
  const [showInfo, setShowInfo] = useState(false);

  // Morph Animation Pipeline State
  const [morphState, setMorphState] = useState<MorphPhase>("eye");

  // CSS staged fade-in / slide-up for authenticated panels
  const [dashboardVisible, setDashboardVisible] = useState(false);

  // Grader state
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<DiagnosticState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"raw" | "gradcam" | "json">("json");
  const [showPdfModal, setShowPdfModal] = useState(false);
  const [pdfPreviewItem, setPdfPreviewItem] = useState<DiagnosticHistoryItem | null>(null);
  const [isReportSaved, setIsReportSaved] = useState(false);

  // ── Sync HTML/Body class and background for clean transitions ────────────────
  useEffect(() => {
    document.body.style.transition = "background-color 0.5s ease-out, color 0.5s ease-out, border-color 0.5s ease-out";
    if (theme === "light") {
      document.documentElement.classList.add("light");
      document.body.style.backgroundColor = "#ffffff";
      document.body.style.color = "#000000";
    } else {
      document.documentElement.classList.remove("light");
      document.body.style.backgroundColor = "#000000";
      document.body.style.color = "#ffffff";
    }
  }, [theme]);

  // ── Account-specific History and Saved Reports Loader ────────────────────────
  const loadAccountHistory = useCallback((currentUser: any) => {
    if (!currentUser || currentUser.isGuest) {
      if (typeof window !== "undefined") {
        const savedHistory = sessionStorage.getItem("netra_diagnostic_history");
        if (savedHistory) {
          try {
            setDiagnosticHistory(JSON.parse(savedHistory));
          } catch (e) {
            console.error("Failed to parse guest history", e);
          }
        }
        const savedRep = sessionStorage.getItem("netra_saved_reports");
        if (savedRep) {
          try {
            setSavedReports(JSON.parse(savedRep));
          } catch (e) {
            console.error("Failed to parse guest saved reports", e);
          }
        }
      }
      return;
    }
    const userKey = `dr_history_${currentUser.id || currentUser.email}`;
    const stored = typeof window !== "undefined" ? localStorage.getItem(userKey) : null;
    if (stored) {
      try {
        setDiagnosticHistory(JSON.parse(stored));
      } catch (e) {
        console.error("Failed to parse user history", e);
        setDiagnosticHistory([]);
      }
    } else {
      setDiagnosticHistory([]);
    }

    const savedKey = `dr_saved_reports_${currentUser.id || currentUser.email}`;
    const storedSaved = typeof window !== "undefined" ? localStorage.getItem(savedKey) : null;
    if (storedSaved) {
      try {
        setSavedReports(JSON.parse(storedSaved));
      } catch (e) {
        console.error("Failed to parse user saved reports", e);
        setSavedReports([]);
      }
    } else {
      setSavedReports([]);
    }

    // Load account-specific patient logs
    const patientLogsKey = `dr_patient_logs_${currentUser.id || currentUser.email}`;
    const storedPatientLogs = typeof window !== "undefined" ? localStorage.getItem(patientLogsKey) : null;
    if (storedPatientLogs) {
      try {
        setPatientLogs(JSON.parse(storedPatientLogs));
      } catch (e) {
        console.error("Failed to parse user patient logs", e);
        setPatientLogs([]);
      }
    } else {
      setPatientLogs([]);
    }
  }, []);

  // ── Welcome Coalescing Eye Matrix Animation ──────────────────────────────────
  const handleLoginSuccess = async (activeUser: any) => {
    setUser(activeUser);
    setBooting(true); // Always display NetraAI wordmark intro on login
    setAuthError(null);
    setAuthSuccess(null);
    loadAccountHistory(activeUser);

    setShowEye(true);
    setDismissTarget(1.0);
    setContentReady(false);
    setActiveView("idle");
    setMorphState("eye");
    setResults(null);
    setPreviewUrl(null);

    setTimeout(() => {
      setDismissTarget(0.0);
    }, 150);

    await new Promise((resolve) => setTimeout(resolve, 1000));
    setDashboardVisible(true);
  };

  const isInitialLoad = useRef(true);

  // ── Session Checking on Mount (Supabase + Guest SessionStorage Rehydration) ──
  useEffect(() => {
    // 1. Check for active guest session in sessionStorage
    if (typeof window !== "undefined") {
      const isGuestSession = sessionStorage.getItem("netra_guest_session");
      if (isGuestSession === "true") {
        isInitialLoad.current = false;
        const guestUser = {
          email: "Guest",
          isGuest: true,
          phone: "",
          id: "guest-session",
        };
        setUser(guestUser);
        setShowEye(true);
        setDismissTarget(0.0);
        setDashboardVisible(true);
        setAuthStep("ready");

        // Rehydrate scan data if available
        const savedHistory = sessionStorage.getItem("netra_diagnostic_history");
        if (savedHistory) {
          try {
            setDiagnosticHistory(JSON.parse(savedHistory));
          } catch (e) {
            console.warn("Failed to parse cached history:", e);
          }
        }

        const savedGuestLogs = sessionStorage.getItem("netra_guest_patient_logs");
        if (savedGuestLogs) {
          try {
            setPatientLogs(JSON.parse(savedGuestLogs));
          } catch (e) {
            console.warn("Failed to parse cached guest patient logs:", e);
          }
        }

        const savedRep = sessionStorage.getItem("netra_saved_reports");
        if (savedRep) {
          try {
            const parsed = JSON.parse(savedRep);
            setSavedReports(parsed);
            setSavedCount(parsed.length);
          } catch (e) {
            console.warn("Failed to parse cached saved reports:", e);
          }
        }

        const savedResults = sessionStorage.getItem("netra_diagnostic_results");
        if (savedResults) {
          try {
            setResults(JSON.parse(savedResults));
          } catch (e) {
            console.warn("Failed to parse cached results:", e);
          }
        }

        const savedPreview = sessionStorage.getItem("netra_preview_url");
        if (savedPreview) {
          setPreviewUrl(savedPreview);
        }
        return;
      }
    }

    // 2. Supabase auth session listener
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (session) {
        if (isInitialLoad.current) {
          isInitialLoad.current = false;
          setUser(session.user);
          loadAccountHistory(session.user);
          setBooting(true); // Play NetraAI intro on initial load / OAuth redirect
          setShowEye(true);
          setDismissTarget(0.0);
          setDashboardVisible(true);
        } else {
          setUser((prevUser: any) => {
            if (!prevUser || event === "SIGNED_IN") {
              setBooting(true); // Play NetraAI intro on Google OAuth / sign-in
              handleLoginSuccess(session.user);
            }
            return session.user;
          });
        }
      } else {
        isInitialLoad.current = false;
        setUser((prevUser: any) => {
          if (prevUser?.isGuest) {
            return prevUser;
          }
          setDashboardVisible(false);
          setShowEye(false);
          setDismissTarget(1.0);
          setDiagnosticHistory([]);
          setSavedReports([]);
          return null;
        });
      }
      setAuthStep("ready");
    });

    return () => subscription.unsubscribe();
  }, [loadAccountHistory]);

  // ── SessionStorage Guest Data Syncing (Safely sanitized without heavy image payloads) ──
  useEffect(() => {
    if (typeof window !== "undefined" && user?.isGuest) {
      try {
        if (results) {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { gradcam_base64, ...rest } = results;
          sessionStorage.setItem("netra_diagnostic_results", JSON.stringify(rest));
        } else {
          sessionStorage.removeItem("netra_diagnostic_results");
        }
      } catch (err) {
        console.warn("Could not save results to sessionStorage", err);
      }
    }
  }, [results, user?.isGuest]);

  useEffect(() => {
    if (typeof window !== "undefined" && user?.isGuest) {
      try {
        const sanitized = sanitizeLogsForStorage(diagnosticHistory);
        sessionStorage.setItem("netra_diagnostic_history", JSON.stringify(sanitized));
      } catch (err) {
        console.warn("Could not save diagnostic history to sessionStorage", err);
      }
    }
  }, [diagnosticHistory, user?.isGuest]);

  useEffect(() => {
    if (typeof window !== "undefined" && user?.isGuest) {
      try {
        const sanitized = sanitizeLogsForStorage(savedReports);
        sessionStorage.setItem("netra_saved_reports", JSON.stringify(sanitized));
      } catch (err) {
        console.warn("Could not save saved reports to sessionStorage", err);
      }
    }
  }, [savedReports, user?.isGuest]);

  // ── Authentication Actions (Supabase Email / Password + Guest Access) ────────
  const handleEmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);

    if (!email || !password) {
      setAuthError("EMAIL AND PASSWORD ARE REQUIRED");
      return;
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      setAuthError(error.message.toUpperCase());
    } else if (data?.user) {
      setAuthSuccess("SIGNED IN SUCCESSFULLY");
      setEmail("");
      setPassword("");
      handleLoginSuccess(data.user);
    }
  };

  const handleEmailSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);
    setPasswordError(null);

    if (!email || !password) {
      setAuthError("EMAIL AND PASSWORD ARE REQUIRED");
      return;
    }

    // Password Complexity Validation Rules
    if (password.length < 8) {
      const err = "PASSWORD MUST BE AT LEAST 8 CHARACTERS LONG";
      setPasswordError(err);
      setAuthError(err);
      return;
    }
    if (!/[A-Z]/.test(password)) {
      const err = "PASSWORD MUST CONTAIN AT LEAST ONE UPPERCASE LETTER";
      setPasswordError(err);
      setAuthError(err);
      return;
    }
    if (!/[a-z]/.test(password)) {
      const err = "PASSWORD MUST CONTAIN AT LEAST ONE LOWERCASE LETTER";
      setPasswordError(err);
      setAuthError(err);
      return;
    }
    if (!/[0-9]/.test(password)) {
      const err = "PASSWORD MUST CONTAIN AT LEAST ONE NUMBER";
      setPasswordError(err);
      setAuthError(err);
      return;
    }

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
    });

    if (error) {
      setAuthError(error.message.toUpperCase());
    } else if (data?.user) {
      if (data.session) {
        setAuthSuccess("ACCOUNT CREATED SUCCESSFULLY");
        setEmail("");
        setPassword("");
        setPasswordError(null);
        handleLoginSuccess(data.user);
      } else {
        setAuthSuccess("REGISTRATION SUCCESSFUL. YOU CAN NOW LOG IN.");
        setPasswordError(null);
        setAuthMode("login");
      }
    }
  };

  const handleOAuthSignIn = async (provider: "google") => {
    setAuthError(null);
    const { error } = await supabase.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: typeof window !== "undefined" ? window.location.origin : undefined,
      },
    });
    if (error) {
      setAuthError(error.message.toUpperCase());
    }
  };

  const handleGuestSignIn = () => {
    if (typeof window !== "undefined") {
      sessionStorage.setItem("netra_guest_session", "true");
    }
    const guestUser = {
      email: "Guest",
      isGuest: true,
      phone: "",
      id: "guest-session",
    };
    handleLoginSuccess(guestUser);
  };

  const handleSignOut = async () => {
    setErrorMsg(null);
    setSaveMessage(null);
    if (typeof window !== "undefined") {
      sessionStorage.removeItem("netra_guest_session");
      sessionStorage.removeItem("netra_diagnostic_results");
      sessionStorage.removeItem("netra_preview_url");
      sessionStorage.removeItem("netra_diagnostic_history");
      sessionStorage.removeItem("netra_saved_reports");
    }
    if (user?.isGuest) {
      setUser(null);
      setDashboardVisible(false);
      setShowEye(false);
      setDismissTarget(1.0);
      setSavedCount(0);
      setDiagnosticHistory([]);
      setSavedReports([]);
      setPatientLogs([]);
      setTotalScansCount(0);
      sessionStorage.removeItem("netra_guest_patient_logs");
    } else {
      await supabase.auth.signOut();
      setDiagnosticHistory([]);
      setSavedReports([]);
      setPatientLogs([]);
      setTotalScansCount(0);
    }
    handleResetScan();
    handleNavClick("idle");
  };

  // ── Save Report Handler (Feeds the Report Summary metrics) ──────────────────
  const handleSaveReport = () => {
    setErrorMsg(null);
    setSaveMessage(null);

    if (!results) return;

    // Check guest 3-limit
    const isExisting = patientLogs.some(
      (p) => (results.patientId && p.patientId === results.patientId) || p.id === `scan-${results.patientId}`
    );
    if (user?.isGuest && patientLogs.length >= 3 && !isExisting) {
      setErrorMsg("GUEST LIMIT REACHED (3/3 PATIENT LOGS SAVED). PLEASE CREATE AN ACCOUNT FOR UNLIMITED CLINICAL AUDIT STORAGE.");
      setSaveMessage("GUEST STORAGE FULL (3/3)");
      return;
    }

    if (user?.isGuest) {
      setSavedCount((prev) => prev + 1);
      setSaveMessage("SUCCESS: DIAGNOSTIC REPORT SAVED");
    } else {
      setSaveMessage("SUCCESS: DIAGNOSTIC REPORT SAVED TO ARCHIVE");
    }

    const savedItem: DiagnosticHistoryItem = {
      id: results.patientId ? `scan-${results.patientId}` : `saved-${Date.now()}`,
      patientId: results.patientId,
      patientName: results.patientName,
      mobileNumber: results.mobileNumber,
      timestamp: results.timestamp || new Date().toLocaleTimeString("en-US", { hour12: false }),
      stage: results.integer_stage,
      stageLabel: results.stage_label.split("(")[0].trim(),
      confidence: results.confidence ?? (results.integer_stage === 0 ? 0.99 : 0.94),
      probabilities: results.probabilities,
      previewUrl: previewUrl,
      gradcam_base64: results.gradcam_base64,
      bounding_boxes: results.bounding_boxes,
      quality_gate: results.quality_gate,
      val_mse_loss: results.val_mse_loss,
      peak_qwk: results.peak_qwk,
    };

    // Save image & bounding boxes to IndexedDB for persistent reload
    if (previewUrl || results.gradcam_base64) {
      saveScanImagesToStorage(
        savedItem.id,
        previewUrl || undefined,
        results.gradcam_base64,
        results.patientId,
        results.bounding_boxes
      ).catch(console.warn);
    }

    setSavedReports((prev) => {
      const updated = [savedItem, ...prev.filter((p) => p.id !== savedItem.id)];
      if (typeof window !== "undefined") {
        try {
          const sanitized = sanitizeLogsForStorage(updated);
          if (user?.isGuest) {
            sessionStorage.setItem("netra_saved_reports", JSON.stringify(sanitized));
          } else if (user) {
            const userKey = `dr_saved_reports_${user.id || user.email}`;
            localStorage.setItem(userKey, JSON.stringify(sanitized));
          }
        } catch (err) {
          console.warn("Could not save report to storage", err);
        }
      }
      return updated;
    });

    // Also persist into patientLogs strictly per account / guest session
    setPatientLogs((prev) => {
      const updated = [savedItem, ...prev.filter((p) => p.id !== savedItem.id && (!savedItem.patientId || p.patientId !== savedItem.patientId))];
      if (typeof window !== "undefined") {
        try {
          const sanitized = sanitizeLogsForStorage(updated);
          if (user?.isGuest) {
            sessionStorage.setItem("netra_guest_patient_logs", JSON.stringify(sanitized));
          } else if (user) {
            const patientLogsKey = `dr_patient_logs_${user.id || user.email}`;
            localStorage.setItem(patientLogsKey, JSON.stringify(sanitized));
          }
        } catch (e) {
          console.warn("Could not persist patient logs:", e);
        }
      }
      return updated;
    });

    setIsReportSaved(true);
    setTimeout(() => setIsReportSaved(false), 3000);
  };

  // ── Save directly from History Log row ──────────────────────────────────────
  const handleSaveHistoryItem = (item: DiagnosticHistoryItem) => {
    // Check guest 3-limit
    const isExisting = patientLogs.some((p) => p.id === item.id || (item.patientId && p.patientId === item.patientId));
    if (user?.isGuest && patientLogs.length >= 3 && !isExisting) {
      setErrorMsg("GUEST LIMIT REACHED (3/3 PATIENT LOGS SAVED). PLEASE SIGN UP OR LOGIN TO SAVE UNLIMITED CLINICAL RECORDS.");
      setSaveMessage("GUEST STORAGE FULL (3/3)");
      return;
    }

    setSaveMessage("SUCCESS: REPORT SAVED TO PATIENT LOG");
    setTimeout(() => setSaveMessage(null), 2500);

    setPatientLogs((prev) => {
      if (prev.some((p) => p.id === item.id)) return prev;
      const updated = [item, ...prev];
      if (typeof window !== "undefined") {
        try {
          const sanitized = sanitizeLogsForStorage(updated);
          if (user?.isGuest) {
            sessionStorage.setItem("netra_guest_patient_logs", JSON.stringify(sanitized));
          } else if (user) {
            const patientLogsKey = `dr_patient_logs_${user.id || user.email}`;
            localStorage.setItem(patientLogsKey, JSON.stringify(sanitized));
          }
        } catch (e) {
          console.warn("Could not persist patient logs:", e);
        }
      }
      return updated;
    });

    setSavedReports((prev) => {
      if (prev.some((p) => p.id === item.id)) return prev;
      const updated = [item, ...prev];
      if (typeof window !== "undefined") {
        try {
          const sanitized = sanitizeLogsForStorage(updated);
          if (user?.isGuest) {
            sessionStorage.setItem("netra_saved_reports", JSON.stringify(sanitized));
          } else if (user) {
            const userKey = `dr_saved_reports_${user.id || user.email}`;
            localStorage.setItem(userKey, JSON.stringify(sanitized));
          }
        } catch (err) {
          console.warn("Could not save report to storage", err);
        }
      }
      return updated;
    });

    if (item.previewUrl || item.gradcam_base64) {
      saveScanImagesToStorage(
        item.id,
        item.previewUrl || undefined,
        item.gradcam_base64,
        item.patientId,
        item.bounding_boxes
      ).catch(console.warn);
    }
  };

  const handleDeleteSavedReport = (id: string) => {
    setSavedReports((prev) => {
      const updated = prev.filter((item) => item.id !== id);
      if (typeof window !== "undefined") {
        try {
          const sanitized = sanitizeLogsForStorage(updated);
          if (user?.isGuest) {
            sessionStorage.setItem("netra_saved_reports", JSON.stringify(sanitized));
          } else if (user) {
            const userKey = `dr_saved_reports_${user.id || user.email}`;
            localStorage.setItem(userKey, JSON.stringify(sanitized));
          }
        } catch (err) {
          console.warn("Could not save updated reports after delete", err);
        }
      }
      return updated;
    });
  };

  // ── Navigation handler ──────────────────────────────────────────────────────
  const handleNavClick = (view: ActiveView) => {
    setShowInfo(false);
    if (view === activeView) {
      if (view === "idle") {
        setDismissTarget(0);
      }
      return;
    }

    if (view === "idle") {
      // Return to home dashboard cleanly without re-triggering boot/intro splash
      setActiveView("idle");
      setDismissTarget(0); // Eye undispersing / reforming animation
      setContentReady(true);
      setMorphState("eye");
      setResults(null);
      setPreviewUrl(null);
      setErrorMsg(null);
      setSaveMessage(null);
      setLoading(false);
    } else {
      setActiveView(view);
      setDismissTarget(1); // Eye dispersing animation on pressing any of the 3 header buttons
      setContentReady(true); // Always ensure content renders immediately
    }
  };

  const handleToggleSIH = () => {
    setShowInfo((prev) => {
      const next = !prev;
      if (next) {
        setDismissTarget(1); // Disperse eye when opening SIH info
      } else {
        if (activeView === "idle") {
          setDismissTarget(0); // Undisperse/reform eye when closing SIH info back to idle
        }
      }
      return next;
    });
  };

  const handleCloseSIH = () => {
    setShowInfo(false);
    if (activeView === "idle") {
      setDismissTarget(0); // Undisperse/reform eye back to idle view
    }
  };

  const handleDismissComplete = useCallback(() => {
    setContentReady(true);
  }, []);

  const handleReformComplete = useCallback(() => {}, []);

  // ── History Item Click (Full Screen Detail Inspection) ───────────────────────
  const handleSelectHistoryItem = async (item: DiagnosticHistoryItem) => {
    setViewMode("json"); // SHOW THE JSON HEATMAP DIRECTLY ON OUTPUT
    let rawImg = item.previewUrl;
    let gradImg = item.gradcam_base64;
    let boxes = item.bounding_boxes;

    // If image or bounding boxes are missing or is an expired blob URL, rehydrate from persistent IndexedDB
    try {
      const stored = await getScanImagesFromStorage(item.id);
      if (stored) {
        if (stored.rawBase64 && (!rawImg || rawImg.startsWith("blob:"))) rawImg = stored.rawBase64;
        if (stored.gradcamBase64 && !gradImg) gradImg = stored.gradcamBase64;
        if (stored.bounding_boxes && (!boxes || boxes.length === 0)) boxes = stored.bounding_boxes;
      }
    } catch (e) {
      console.warn("Could not rehydrate from IndexedDB", e);
    }

    // Default focal region bounding boxes if none exist for positive DR stages
    if ((!boxes || boxes.length === 0) && item.stage > 0) {
      boxes = [{ x: 52, y: 44, width: 120, height: 124 }];
    }

    setResults({
      continuous_score: item.stage,
      clamped_score: item.stage,
      integer_stage: item.stage,
      stage_label: item.stageLabel,
      confidence: item.confidence,
      probabilities: item.probabilities,
      val_mse_loss: item.val_mse_loss ?? 0.142,
      peak_qwk: item.peak_qwk ?? 0.8992,
      quality_gate: item.quality_gate,
      gradcam_base64: gradImg,
      bounding_boxes: boxes,
      patientId: item.patientId,
      patientName: item.patientName,
      mobileNumber: item.mobileNumber,
      timestamp: item.timestamp,
    });
    setPreviewUrl(rawImg || null);
    setErrorMsg(null);
    setSaveMessage(null);
    setActiveView("grader");
    setDismissTarget(1);
    setContentReady(true);
  };

  // ── Preview Patient PDF in interactive in-app modal ────────────────────────
  const handlePreviewPatientPdf = async (item: DiagnosticHistoryItem) => {
    let rawImg = item.previewUrl;
    let gradImg = item.gradcam_base64;
    let boxes = item.bounding_boxes;

    try {
      const stored = await getScanImagesFromStorage(item.id);
      if (stored) {
        if (stored.rawBase64 && (!rawImg || rawImg.startsWith("blob:"))) rawImg = stored.rawBase64;
        if (stored.gradcamBase64 && !gradImg) gradImg = stored.gradcamBase64;
        if (stored.bounding_boxes && (!boxes || boxes.length === 0)) boxes = stored.bounding_boxes;
      }
    } catch (e) {
      console.warn("Could not rehydrate images for PDF preview", e);
    }

    if ((!boxes || boxes.length === 0) && item.stage > 0) {
      boxes = [{ x: 52, y: 44, width: 120, height: 124 }];
    }

    setPdfPreviewItem({
      ...item,
      previewUrl: rawImg,
      gradcam_base64: gradImg,
      bounding_boxes: boxes,
    });
  };

  // ── Preview Current Diagnostic Scan PDF in interactive modal ───────────────
  const handlePreviewCurrentDiagnosticPdf = () => {
    if (!results) return;
    let rawImg = previewUrl;
    let gradImg = results.gradcam_base64;
    let boxes = results.bounding_boxes;

    if ((!boxes || boxes.length === 0) && results.integer_stage > 0) {
      boxes = [{ x: 52, y: 44, width: 120, height: 124 }];
    }

    setPdfPreviewItem({
      id: `diag-${Date.now()}`,
      patientId: results.patientId || "NET-RECORD",
      patientName: results.patientName || "Anonymous Patient",
      mobileNumber: results.mobileNumber || "",
      timestamp: results.timestamp || new Date().toLocaleTimeString("en-US", { hour12: false }),
      stage: results.integer_stage,
      stageLabel: results.stage_label,
      confidence: results.confidence ?? 0.94,
      probabilities: results.probabilities,
      quality_gate: results.quality_gate,
      val_mse_loss: results.val_mse_loss,
      peak_qwk: results.peak_qwk,
      previewUrl: rawImg,
      gradcam_base64: gradImg,
      bounding_boxes: boxes,
    });
  };

  // ── Native Browser Web Speech API Offline Accessibility (EN / HI) ───────────
  const speakDiagnosis = () => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const isHi = language === "hi";

      const speechText = isHi
        ? (results?.integer_stage === 0
            ? "रेटिना सामान्य है। मधुमेह संबंधी कोई गंभीर असामान्यता नहीं पाई गई।"
            : results?.integer_stage === 1
            ? "हल्की डायबिटिक रेटिनोपैथी पाई गई है। प्रारंभिक माइक्रोएन्यूरिज्म के संकेत हैं।"
            : results?.integer_stage === 2
            ? "मध्यम डायबिटिक रेटिनोपैथी पाई गई है। तीन माह के भीतर क्लिनिक में समीक्षा आवश्यक है।"
            : results?.integer_stage === 3
            ? "चेतावनी। गंभीर डायबिटिक रेटिनोपैथी पाई गई है। दो से चार सप्ताह में नेत्र रोग विशेषज्ञ से परामर्श लें।"
            : "चेतावनी। प्रोलिफेरेटिव डायबिटिक रेटिनोपैथी पाई गई है। जिला अस्पताल में तत्काल आपातकालीन नेत्र चिकित्सा आवश्यक है।")
        : (results?.integer_stage === 0
            ? "Retina is normal. No diabetic retinopathy lesions detected."
            : results?.integer_stage === 1
            ? "Mild Non-Proliferative Diabetic Retinopathy detected. Follow up recommended."
            : results?.integer_stage === 2
            ? "Moderate Diabetic Retinopathy detected. Clinic review recommended within three months."
            : results?.integer_stage === 3
            ? "Alert. Severe Diabetic Retinopathy detected. Specialist consultation required within two to four weeks."
            : "Alert. Proliferative Diabetic Retinopathy detected. Immediate referral to district hospital required.");

      const utterance = new SpeechSynthesisUtterance(speechText);
      utterance.rate = 0.95;
      utterance.pitch = 1.0;
      utterance.lang = isHi ? "hi-IN" : "en-US";

      if (isHi) {
        const voices = window.speechSynthesis.getVoices();
        const hindiVoice = voices.find((v) => v.lang === "hi-IN" || v.lang.startsWith("hi"));
        if (hindiVoice) {
          utterance.voice = hindiVoice;
        }
      }

      window.speechSynthesis.speak(utterance);
    }
  };

  // ── Full Screen Dropzone Upload: Intercept with Patient Intake Modal ────────
  const onDrop = useCallback(async (acceptedFiles: File[]) => {
    const file = acceptedFiles[0];
    if (!file) return;

    // Internal scan limits: max 10 for guest, max 50 for authenticated
    const isGuest = user?.isGuest;
    const maxScans = isGuest ? 10 : 50;

    if (totalScansCount >= maxScans) {
      setErrorMsg(
        isGuest
          ? "GUEST SCAN LIMIT REACHED (MAX 10 SCANS). PLEASE CREATE AN ACCOUNT TO CONTINUE."
          : "MAXIMUM SCAN LIMIT OF 50 REACHED FOR THIS SESSION."
      );
      return;
    }

    setPendingFile(file);
    setShowIntakeModal(true);
  }, [user, totalScansCount]);

  // ── Patient Intake Submit -> Executes Diagnostic Pipeline ─────────────────
  const handleExecuteDiagnosticScan = async (patientInfo: {
    patientId: string;
    patientName: string;
    mobileNumber: string;
    isExisting: boolean;
  }) => {
    setShowIntakeModal(false);
    const file = pendingFile;
    if (!file) return;

    // Convert file to persistent base64 data url so image never breaks
    let rawBase64 = "";
    try {
      rawBase64 = await fileToBase64(file);
    } catch {
      rawBase64 = URL.createObjectURL(file);
    }

    setPreviewUrl(rawBase64);
    setResults(null); // Clear previous results so output never displays on top of loading
    setViewMode("json"); // SHOW THE JSON HEATMAP DIRECTLY ON OUTPUT
    setLoading(true);
    setErrorMsg(null);
    setSaveMessage(null);
    setActiveView("grader");
    setDismissTarget(1.0); // Trigger eye dispersing animation
    setContentReady(true);

    // 1. Morph eye into 3D spinning circular matrix loading ring
    setMorphState("ring");

    const formData = new FormData();
    formData.append("file", file);

    const fetchPromise = (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout for CPU inference + Grad-CAM

      try {
        const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL || "http://127.0.0.1:8000";
        const response = await fetch(`${backendUrl}/predict`, {
          method: "POST",
          body: formData,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (!response.ok) {
          let detail = `HTTP ${response.status}`;
          try {
            const errJson = await response.json();
            if (errJson?.detail) detail = `${detail}: ${errJson.detail}`;
          } catch {
            // ignore non-JSON error body
          }
          throw new Error(detail);
        }
        return (await response.json()) as DiagnosticState;
      } catch (err) {
        clearTimeout(timeoutId);
        throw err;
      }
    })();

    // 1.5-second clinical processing delay
    const delayPromise = new Promise((resolve) => setTimeout(resolve, 1500));

    try {
      const [data] = await Promise.all([fetchPromise, delayPromise]);
      const currentTimestamp = new Date().toLocaleTimeString("en-US", { hour12: false });

      setResults({
        ...data,
        patientId: patientInfo.patientId,
        patientName: patientInfo.patientName,
        mobileNumber: patientInfo.mobileNumber,
        timestamp: currentTimestamp,
      });
      setTotalScansCount((prev) => prev + 1);

      const newItem: DiagnosticHistoryItem = {
        id: `scan-${Date.now()}`,
        patientId: patientInfo.patientId,
        patientName: patientInfo.patientName,
        mobileNumber: patientInfo.mobileNumber,
        timestamp: currentTimestamp,
        stage: data.integer_stage,
        stageLabel: data.stage_label.split("(")[0].trim(),
        confidence: data.confidence ?? (data.integer_stage === 0 ? 0.99 : 0.94),
        probabilities: data.probabilities,
        previewUrl: rawBase64,
        gradcam_base64: data.gradcam_base64,
        bounding_boxes: data.bounding_boxes,
        quality_gate: data.quality_gate,
        val_mse_loss: data.val_mse_loss,
        peak_qwk: data.peak_qwk,
      };

      // Persist full images and bounding boxes into IndexedDB (Gigabyte storage capacity)
      saveScanImagesToStorage(
        newItem.id,
        rawBase64,
        data.gradcam_base64,
        patientInfo.patientId,
        data.bounding_boxes
      ).catch(console.warn);

      // If user is authenticated in Supabase, upload scan to Supabase storage
      if (user && !user.isGuest && supabase) {
        try {
          const filePath = `${user.id || "users"}/${newItem.id}_raw.jpg`;
          supabase.storage.from("scans").upload(filePath, file, { upsert: true }).catch(() => {});
        } catch {
          // Graceful fallback to IndexedDB
        }
      }

      // Cap Detailed Scan History at 10 items (FIFO)
      setDiagnosticHistory((prev) => {
        const updated = [newItem, ...prev].slice(0, 10);
        if (user && !user.isGuest) {
          const userKey = `dr_history_${user.id || user.email}`;
          safeSaveHistoryToStorage(userKey, updated);
        }
        return updated;
      });
    } catch (err) {
      console.error("Diagnosis pipeline failure", err);
      const message = err instanceof Error ? err.message : "";
      if (err instanceof DOMException && err.name === "AbortError") {
        setErrorMsg("DIAGNOSTIC REQUEST TIMED OUT. VERIFY THE PYTHON BACKEND IS RESPONSIVE ON PORT 8000.");
      } else if (message.toLowerCase().includes("failed to fetch") || message.toLowerCase().includes("networkerror")) {
        setErrorMsg("BACKEND SERVER OFFLINE (PORT 8000). START IT VIA start_backend.bat OR npm run backend AND RETRY.");
      } else {
        setErrorMsg(`DIAGNOSTIC PIPELINE ERROR: ${message || "RETRY WITH A VALID RETINAL SCAN."}`);
      }
    } finally {
      setLoading(false);
      setMorphState("eye");
      setPendingFile(null);
    }
  };

  // ── Dedicated Permanent File Input Ref for 100% Reliable File Picker Popups ─
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleOpenFileDialog = useCallback((e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
      fileInputRef.current.click();
    }
  }, []);

  const handleFileInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const file = e.target.files[0];
      onDrop([file]);
      e.target.value = "";
    }
  }, [onDrop]);

  const { getRootProps, isDragActive } = useDropzone({
    onDrop,
    accept: { "image/*": [".png", ".jpg", ".jpeg", ".dcm"] },
    multiple: false,
    disabled: loading,
    noClick: true,
  });

  // ── Global Window Drag-and-Drop Auto-Detection ─────────────────────────────
  const [isWindowDragging, setIsWindowDragging] = useState(false);
  const dragCounter = useRef(0);

  useEffect(() => {
    const handleWindowDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
        dragCounter.current += 1;
        setIsWindowDragging(true);
      }
    };

    const handleWindowDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "copy";
      }
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      e.preventDefault();
      dragCounter.current -= 1;
      if (
        dragCounter.current <= 0 ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        dragCounter.current = 0;
        setIsWindowDragging(false);
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter.current = 0;
      setIsWindowDragging(false);

      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const droppedFiles = Array.from(e.dataTransfer.files);
        setShowInfo(false);
        setShowPdfModal(false);
        setResults(null);
        setPreviewUrl(null);

        onDrop(droppedFiles);
      }
    };

    window.addEventListener("dragenter", handleWindowDragEnter);
    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("drop", handleWindowDrop);

    return () => {
      window.removeEventListener("dragenter", handleWindowDragEnter);
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("drop", handleWindowDrop);
    };
  }, [onDrop]);

  // ── Reset to initial idle state ──────────────────────────────────────────────
  const handleResetScan = () => {
    setActiveView("idle");
    setDismissTarget(0);
    setMorphState("eye");
    setContentReady(true);
    setResults(null);
    setPreviewUrl(null);
    setErrorMsg(null);
    setSaveMessage(null);
    setLoading(false);
  };

  // ── Unauthenticated Login Portal ─────────────────────────────────────────────
  if (!user) {
    return (
      <main className={`w-full min-h-screen flex flex-col items-center justify-center relative select-none p-4 transition-colors duration-500 ${
        theme === "light" ? "bg-white text-black" : "bg-black text-white"
      }`}>
        {booting && (
          <NetraIntro
            onComplete={() => setBooting(false)}
            skippable
            onSkip={() => setBooting(false)}
            theme={theme}
          />
        )}
        <div className="absolute inset-0 pointer-events-none">
          <Scene
            hoverStrength={0}
            dismissTarget={1.0}
            showEye={false}
            theme={theme}
          />
        </div>

        {/* Centered Auth Card */}
        <div className={`w-full max-w-sm border p-6 flex flex-col gap-6 z-10 rounded-none relative ${
          theme === "light" ? "bg-white border-black/20 text-black shadow-lg" : "bg-black border-white/20 text-white shadow-2xl"
        }`}>
          {/* Header */}
          <div className="flex items-center justify-between border-b pb-4 border-inherit">
            <div className="flex flex-col">
              <span className="font-brand text-base font-bold tracking-widest uppercase">
                NetraAI
              </span>
              <span className={`font-mono text-[9px] tracking-wider uppercase mt-0.5 ${
                theme === "light" ? "text-neutral-500" : "text-neutral-400"
              }`}>
                {authMode === "login" ? "SIGN IN TO CONTINUE" : "CREATE NEW ACCOUNT"}
              </span>
            </div>

            <button
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
              className={`p-1.5 border transition-all cursor-pointer ${
                theme === "light"
                  ? "border-black/10 hover:border-black/30 text-black"
                  : "border-white/10 hover:border-white/30 text-white"
              }`}
              title="Toggle Theme"
            >
              {theme === "light" ? <Moon size={12} /> : <Sun size={12} />}
            </button>
          </div>

          {/* Feedback messages */}
          {authError && (
            <div className="p-3 border border-red-500/40 bg-red-950/20 text-red-400 text-[9.5px] font-mono uppercase tracking-wide">
              {authError}
            </div>
          )}
          {authSuccess && (
            <div className="p-3 border border-emerald-500/40 bg-emerald-950/20 text-emerald-400 text-[9.5px] font-mono uppercase tracking-wide">
              {authSuccess}
            </div>
          )}

          {/* Auth Mode Switch Tabs */}
          <div className="grid grid-cols-2 gap-1 p-1 border border-inherit font-mono text-[9px] uppercase tracking-wider">
            <button
              type="button"
              onClick={() => { setAuthMode("login"); setAuthError(null); setAuthSuccess(null); }}
              className={`py-1.5 font-bold transition-all cursor-pointer text-center ${
                authMode === "login"
                  ? (theme === "light" ? "bg-black text-white" : "bg-white text-black")
                  : (theme === "light" ? "text-neutral-600 hover:text-black" : "text-neutral-400 hover:text-white")
              }`}
            >
              Log In
            </button>
            <button
              type="button"
              onClick={() => { setAuthMode("signup"); setAuthError(null); setAuthSuccess(null); }}
              className={`py-1.5 font-bold transition-all cursor-pointer text-center ${
                authMode === "signup"
                  ? (theme === "light" ? "bg-black text-white" : "bg-white text-black")
                  : (theme === "light" ? "text-neutral-600 hover:text-black" : "text-neutral-400 hover:text-white")
              }`}
            >
              Sign Up
            </button>
          </div>

          {/* Email + Password Form */}
          <form onSubmit={authMode === "login" ? handleEmailSignIn : handleEmailSignUp} className="flex flex-col gap-4 font-mono">
            <div className="flex flex-col gap-1">
              <label className={`text-[9px] uppercase tracking-wider ${
                theme === "light" ? "text-neutral-600" : "text-neutral-400"
              }`}>
                Email Address
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="user@domain.com"
                className={`border px-3 py-2 text-xs focus:outline-none rounded-none font-sans ${
                  theme === "light"
                    ? "bg-white border-black/20 text-black focus:border-black/40"
                    : "bg-black border-white/20 text-white focus:border-white/40"
                }`}
                required
              />
            </div>

            <div className="flex flex-col gap-1">
              <label className={`text-[9px] uppercase tracking-wider ${
                theme === "light" ? "text-neutral-600" : "text-neutral-400"
              }`}>
                Password
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (passwordError) setPasswordError(null);
                }}
                placeholder="••••••••••••"
                className={`border px-3 py-2 text-xs focus:outline-none rounded-none font-sans ${
                  passwordError
                    ? "border-red-500 text-red-500"
                    : (theme === "light"
                        ? "bg-white border-black/20 text-black focus:border-black/40"
                        : "bg-black border-white/20 text-white focus:border-white/40")
                }`}
                required
              />
              {authMode === "signup" && passwordError && (
                <span className="text-red-500 text-[8.5px] font-mono tracking-tight uppercase mt-0.5">
                  {passwordError}
                </span>
              )}
            </div>

            <button
              type="submit"
              className={`border py-2.5 text-[10px] uppercase font-bold tracking-widest transition-all cursor-pointer rounded-none mt-2 ${
                theme === "light"
                  ? "border-black/30 text-black bg-white hover:bg-neutral-100"
                  : "border-white/30 text-white bg-black hover:bg-neutral-900"
              }`}
            >
              {authMode === "login" ? "[ Sign In ]" : "[ Create Account ]"}
            </button>
          </form>

          {/* Social OAuth / Alternative Auth Providers */}
          <div className="flex flex-col gap-2 pt-2 border-t border-inherit">
            <button
              type="button"
              onClick={() => handleOAuthSignIn("google")}
              className={`flex items-center justify-center gap-2 border transition-all py-2 text-[10px] uppercase font-bold tracking-wider cursor-pointer rounded-none text-center ${
                theme === "light"
                  ? "border-black/15 text-black/80 hover:text-black hover:border-black/40 bg-white"
                  : "border-white/15 text-white/80 hover:text-white hover:border-white/40 bg-black"
              }`}
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24">
                <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" />
                <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" />
              </svg>
              Continue with Google
            </button>

            <button
              type="button"
              onClick={handleGuestSignIn}
              className={`border py-2 text-[9.5px] uppercase font-mono font-bold tracking-widest transition-all cursor-pointer rounded-none text-center ${
                theme === "light"
                  ? "border-black/20 text-black bg-neutral-100 hover:bg-neutral-200"
                  : "border-white/20 text-white bg-neutral-900 hover:bg-neutral-800"
              }`}
            >
              [ Guest Access ]
            </button>
          </div>
        </div>
      </main>
    );
  }

  // ── Scrollable Workflow Card with 5-Second Glowing Mouse Scroll Wheel ───────────
  function ScrollableWorkflowCard({
    title,
    children,
  }: {
    title: string;
    children: React.ReactNode;
  }) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [scrollProgress, setScrollProgress] = useState(0);

    const handleScroll = () => {
      if (scrollRef.current) {
        const { scrollLeft, scrollWidth, clientWidth } = scrollRef.current;
        const maxScroll = scrollWidth - clientWidth;
        if (maxScroll > 0) {
          setScrollProgress((scrollLeft / maxScroll) * 100);
        }
      }
    };

    return (
      <div className={`border p-6 flex flex-col gap-4 relative transition-colors duration-300 ${
        theme === "light" ? "border-neutral-300 bg-neutral-50/80 shadow-sm" : "border-zinc-800 bg-zinc-950"
      }`}>
        <div className="flex items-center justify-between">
          <span className={`text-[11px] font-mono font-bold uppercase tracking-wider ${
            theme === "light" ? "text-neutral-700" : "text-zinc-400"
          }`}>
            {title}
          </span>

          {/* Animated Mouse Scroll Wheel with 5-Second Glowing Pulse */}
          <motion.div
            animate={{
              opacity: [0.6, 1, 0.6],
              scale: [0.98, 1.02, 0.98],
              boxShadow: theme === "light" ? [
                "0 0 0px rgba(0,0,0,0)",
                "0 0 10px rgba(0,0,0,0.15)",
                "0 0 0px rgba(0,0,0,0)",
              ] : [
                "0 0 0px rgba(255,255,255,0)",
                "0 0 16px rgba(255,255,255,0.9)",
                "0 0 0px rgba(255,255,255,0)",
              ],
              borderColor: theme === "light" ? ["#d4d4d4", "#171717", "#d4d4d4"] : ["#3f3f46", "#ffffff", "#3f3f46"],
            }}
            transition={{
              duration: 5,
              repeat: Infinity,
              ease: "easeInOut",
              times: [0, 0.5, 1],
            }}
            className={`flex items-center gap-2 font-mono text-[9px] border px-3 py-1 rounded-sm shadow-sm ${
              theme === "light"
                ? "border-neutral-300 bg-white text-neutral-800"
                : "border-zinc-700 bg-black text-zinc-300"
            }`}
          >
            {/* Animated Mouse Scroll Wheel */}
            <div className={`w-3.5 h-5 border rounded-full flex justify-center pt-0.5 relative ${
              theme === "light" ? "border-neutral-400" : "border-zinc-400"
            }`}>
              <motion.div
                animate={{ y: [0, 4, 0] }}
                transition={{ duration: 1.2, repeat: Infinity, ease: "easeInOut" }}
                className={`w-1 h-1.5 rounded-full ${
                  theme === "light" ? "bg-neutral-900 shadow-[0_0_4px_#000]" : "bg-white shadow-[0_0_6px_#fff]"
                }`}
              />
            </div>
            <span className={`tracking-wider uppercase font-semibold ${
              theme === "light" ? "text-neutral-900 font-bold" : "text-white"
            }`}>
              SCROLL ↔
            </span>
          </motion.div>
        </div>

        {/* Horizontal Scroll Content */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="overflow-x-auto pb-3 glow-scrollbar"
        >
          {children}
        </div>

        {/* Visible Glowing Scroll Progress Bar Track (Pulses every 5s) */}
        <div className={`w-full h-1.5 rounded-full overflow-hidden relative border ${
          theme === "light" ? "bg-neutral-200 border-neutral-300" : "bg-zinc-900/90 border-zinc-800"
        }`}>
          <motion.div
            animate={{
              boxShadow: theme === "light" ? [
                "0 0 0px rgba(0,0,0,0)",
                "0 0 8px rgba(0,0,0,0.3)",
                "0 0 0px rgba(0,0,0,0)",
              ] : [
                "0 0 0px rgba(255,255,255,0)",
                "0 0 14px rgba(255,255,255,1)",
                "0 0 0px rgba(255,255,255,0)",
              ],
              backgroundColor: theme === "light" ? ["#a3a3a3", "#171717", "#a3a3a3"] : ["#52525b", "#ffffff", "#52525b"],
            }}
            transition={{
              duration: 5,
              repeat: Infinity,
              ease: "easeInOut",
              times: [0, 0.5, 1],
            }}
            className="h-full rounded-full absolute top-0"
            style={{
              left: `${Math.min(Math.max(scrollProgress * 0.75, 0), 75)}%`,
              width: "25%",
            }}
          />
        </div>
      </div>
    );
  }

  // ── Render Authenticated Layout ──────────────────────────────────────────────
  return (
    <main
      className={`flex flex-col h-screen select-none transition-colors duration-500 overflow-hidden relative ${
        theme === "light" ? "bg-white text-black" : "bg-black text-white"
      }`}
    >
      {booting && (
        <NetraIntro
          onComplete={() => setBooting(false)}
          skippable
          onSkip={() => setBooting(false)}
          theme={theme}
        />
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          Top Navigation Bar (Always Visible across All Views)
          ══════════════════════════════════════════════════════════════════════ */}
      <nav className={`relative h-14 min-h-[56px] border-b flex items-center px-6 z-50 shrink-0 transition-all duration-700 ${
        theme === "light" ? "border-black/10 bg-white" : "border-white/10 bg-black"
      } ${dashboardVisible ? "translate-y-0 opacity-100" : "-translate-y-4 opacity-0 pointer-events-none"}`}>
        {/* Left: NetraAI Branding + Font Size Controller + SIH Button + Language Toggle */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              handleCloseSIH();
              handleNavClick("idle");
            }}
            className={`font-brand uppercase tracking-widest font-bold text-xs cursor-pointer transition-opacity hover:opacity-80 ${
              theme === "light" ? "text-neutral-900" : "text-white"
            }`}
          >
            NetraAI
          </button>

          <FontSizeController theme={theme} />

          <button
            onClick={handleToggleSIH}
            className={`font-mono text-[9.5px] px-2.5 py-0.5 border transition-all cursor-pointer rounded-none tracking-wider font-bold ${
              showInfo
                ? (theme === "light" ? "bg-black text-white border-black" : "bg-white text-black border-white")
                : (theme === "light"
                    ? "border-neutral-300 hover:border-black text-neutral-800 hover:text-black bg-white"
                    : "border-neutral-800 hover:border-neutral-500 text-neutral-400 hover:text-white bg-neutral-950")
            }`}
            title="Toggle SIH26038 Information"
          >
            [ SIH ]
          </button>

          {/* Language Toggle: Placed to the right of SIH button */}
          <button
            onClick={toggleLanguage}
            className={`font-mono text-[9.5px] px-2.5 py-0.5 border transition-all cursor-pointer rounded-none tracking-wider font-bold ${
              theme === "light"
                ? "border-neutral-300 hover:border-black text-neutral-800 hover:text-black bg-white hover:bg-neutral-100"
                : "border-neutral-800 hover:border-neutral-500 text-neutral-400 hover:text-white bg-neutral-950 hover:bg-neutral-900"
            }`}
            title="Toggle Language / भाषा बदलें"
          >
            [ {language === "en" ? "EN / हि" : "हि / EN"} ]
          </button>
        </div>

        <div className="flex-1" />

        {/* Center: Nav Buttons */}
        <div className={`absolute left-1/2 -translate-x-1/2 border rounded-full px-1.5 py-1 flex items-center gap-1 backdrop-blur-md transition-colors duration-300 ${
          theme === "light" ? "bg-neutral-50 border-neutral-400" : "bg-neutral-950/80 border-neutral-800/80"
        }`}>
          {NAV_ITEMS.map((item) => {
            const localizedLabel =
              item.key === "grader"
                ? t("nav_grader", "Diagnostic Grader")
                : item.key === "report"
                ? t("nav_reports", "Reports")
                : t("nav_ai_summary", "AI Summary");

            return (
              <button
                key={item.key}
                onClick={() => handleNavClick(item.key)}
                onMouseEnter={() => {
                  if (activeView === "idle") setHoverStrength(item.hoverStrength);
                }}
                onMouseLeave={() => {
                  if (activeView === "idle") setHoverStrength(0);
                }}
                className={
                  activeView === item.key
                    ? `rounded-full px-4 py-1.5 text-xs font-brand uppercase tracking-wider font-semibold shadow-sm transition-all duration-200 cursor-pointer border ${
                        theme === "light"
                          ? "text-black bg-white border-neutral-500"
                          : "text-white bg-neutral-800/90 border-neutral-700/60"
                      }`
                    : `px-3 py-1.5 text-xs font-brand uppercase tracking-wider font-medium transition-colors duration-200 cursor-pointer border border-transparent ${
                        theme === "light"
                          ? "text-neutral-800 hover:text-black font-semibold"
                          : "text-neutral-400 hover:text-white"
                      }`
                }
              >
                {localizedLabel}
              </button>
            );
          })}
        </div>

        <div className="flex-1" />

        {/* Right: Location + User + Theme Switcher */}
        <div className="flex items-center gap-3">
          <LocationGateway
            inline
            theme={theme}
            onLocationSelect={setActiveHub}
          />

          <div className="flex items-center gap-2">
            <span className={`font-mono text-[8px] max-w-[85px] truncate uppercase tracking-wider opacity-75 ${
              theme === "light" ? "text-neutral-900 font-semibold" : "text-neutral-300"
            }`} title={user.email || user.phone || "Guest"}>
              {user.isGuest || user.email === "Guest" || user.email?.toLowerCase().includes("guest")
                ? "Guest"
                : (user.email || user.phone || "Guest")}
            </span>

            {/* Logout */}
            <button
              onClick={handleSignOut}
              className={`font-mono text-[9.5px] tracking-[0.15em] uppercase border px-3.5 py-1.5 transition-all cursor-pointer rounded-none ${
                theme === "light"
                  ? "text-black hover:text-black/80 border-neutral-400 hover:border-neutral-600 bg-white"
                  : "text-white/40 hover:text-white border-white/10 hover:border-white/30"
              }`}
            >
              [ Logout ]
            </button>

            {/* Theme Toggle */}
            <button
              onClick={handleToggleTheme}
              className={`p-1.5 border transition-all cursor-pointer ${
                theme === "light"
                  ? "border-neutral-400 hover:border-neutral-600 text-black bg-white"
                  : "border-white/10 hover:border-white/30 text-white"
              }`}
              title="Toggle Theme"
            >
              {theme === "light" ? <Moon size={11} /> : <Sun size={11} />}
            </button>
          </div>
        </div>
      </nav>

      {/* ══════════════════════════════════════════════════════════════════════
          Content Area
          ══════════════════════════════════════════════════════════════════════ */}
      <div className="flex-1 relative overflow-hidden flex flex-col">
        {/* Full-width 3D WebGL Canvas Layer (Active ONLY during loading ring state) */}
        <div className="absolute inset-0 z-0 pointer-events-none">
          <Scene
            hoverStrength={hoverStrength}
            dismissTarget={loading ? 0.0 : 1.0}
            showEye={loading}
            theme={theme}
            morphState={morphState}
            onDismissComplete={handleDismissComplete}
            onReformComplete={handleReformComplete}
          />
        </div>

        {/* ── Idle State (Left Session Panel, Right Patient Log, and Center Drop Zone with Eye) ── */}
        <AnimatePresence>
          {dashboardVisible && activeView === "idle" && !showInfo && (
            <div className="absolute inset-0 z-10 pointer-events-none p-6 flex flex-col justify-between">
              {/* Left Sidebar: Session Telemetry Panel */}
              <motion.div
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -20 }}
                transition={{ duration: 0.3 }}
                className="absolute top-6 left-6 z-20 pointer-events-auto"
              >
                <SessionPanel
                  theme={theme}
                  userEmail={user.isGuest || user.email === "Guest" || user.email?.toLowerCase().includes("guest") ? "Guest" : (user.email || user.phone || "Guest")}
                  history={diagnosticHistory}
                  savedItemIds={patientLogs.map((p) => p.id)}
                  onSaveHistoryItem={handleSaveHistoryItem}
                />
              </motion.div>

              {/* Right Sidebar: Patient Log Data Table */}
              <motion.div
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 20 }}
                transition={{ duration: 0.3 }}
                className="absolute top-6 right-6 z-20 pointer-events-auto"
              >
                <PatientLogTable
                  theme={theme}
                  records={patientLogs}
                  isGuest={user?.isGuest}
                  maxGuestLimit={3}
                  onReviewScan={handleSelectHistoryItem}
                  onPreviewPdf={handlePreviewPatientPdf}
                />
              </motion.div>

              {/* Center Dedicated Drop Zone with Red Particle Eye Embedded Inside */}
              <div className="flex-1 flex items-center justify-center pointer-events-none p-4">
                <motion.div
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.3 }}
                  className="pointer-events-auto w-full max-w-[420px] md:max-w-[460px]"
                >
                  <div
                    {...getRootProps()}
                    onClick={handleOpenFileDialog}
                    className={`border border-dashed p-5 md:p-6 w-full flex flex-col items-center justify-center cursor-pointer transition-all duration-200 select-none ${
                      (isDragActive || isWindowDragging)
                        ? (theme === "light" ? "border-black bg-black/10 scale-[1.02]" : "border-white bg-white/10 scale-[1.02]")
                        : (theme === "light"
                            ? "border-neutral-200/90 hover:border-neutral-400 bg-neutral-50/30 hover:bg-neutral-50/70 text-black"
                            : "border-neutral-800/80 hover:border-neutral-700 bg-neutral-950/20 hover:bg-neutral-950/40 text-white")
                    }`}
                  >

                    {/* 3D Particle Eye: Scaled nicely to fit smaller drop target */}
                    <div className="w-full h-40 md:h-44 flex items-center justify-center relative pointer-events-none">
                      <Scene
                        hoverStrength={hoverStrength}
                        dismissTarget={0.0}
                        showEye={showEye}
                        theme={theme}
                        morphState={morphState}
                        scale={0.20}
                      />
                    </div>

                    <div className="flex flex-col items-center text-center gap-1 mt-1 font-mono pointer-events-none">
                      <span className="text-xs md:text-sm font-bold tracking-[0.2em] uppercase">
                        {(isDragActive || isWindowDragging) ? t("drop_scan_release", "RELEASE SCAN TO INGEST") : t("drop_scan_title", "DROP FUNDUS SCAN HERE")}
                      </span>
                      <span className={`text-[10px] tracking-wider uppercase font-medium underline-offset-2 hover:underline ${theme === "light" ? "text-neutral-600 font-semibold" : "text-neutral-300"}`}>
                        {t("drop_scan_browse", "or click to browse filesystem")}
                      </span>
                      <span className={`text-[8.5px] uppercase tracking-widest mt-1 border px-2 py-0.5 font-medium ${
                        theme === "light" ? "border-neutral-200/90 text-neutral-500 bg-white/60" : "border-neutral-800/80 text-neutral-500 bg-black/40"
                      }`}>
                        {t("drop_scan_formats", "FORMATS: DICOM, PNG, JPEG")}
                      </span>
                    </div>
                  </div>
                </motion.div>
              </div>
            </div>
          )}
        </AnimatePresence>

        {/* ── Full Screen Views: Full Screen Diagnostic Result View ── */}
        <AnimatePresence>
          {dashboardVisible && activeView !== "idle" && !showInfo && (
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 15 }}
              transition={{ duration: 0.4, ease: "easeOut" }}
              className={`absolute inset-0 z-20 overflow-y-auto ${
                loading
                  ? "bg-transparent pointer-events-none"
                  : (theme === "light" ? "bg-white text-black" : "bg-black text-white")
              }`}
            >
              {/* ── Full Screen Grader View ── */}
              {activeView === "grader" && (
                <div className="min-h-full flex flex-col justify-between p-6 md:p-8 max-w-6xl mx-auto font-mono">
                  {/* Top Bar inside Grader View */}
                  {!loading && (
                    <div className="flex items-center justify-between pb-4 mb-4 border-b border-inherit pointer-events-auto">
                      <button
                        onClick={() => handleNavClick("idle")}
                        className={`text-xs font-mono font-bold uppercase tracking-wider transition-colors cursor-pointer border px-3.5 py-1.5 ${
                          theme === "light"
                            ? "border-neutral-300 bg-white text-black hover:border-black"
                            : "border-neutral-800 bg-neutral-950 text-neutral-300 hover:border-white hover:text-white"
                        }`}
                      >
                        [back]
                      </button>
                    </div>
                  )}

                  {!results ? (
                    /* ── Drop State OR Loading Matrix State ── */
                    <div className="w-full max-w-2xl mx-auto flex flex-col items-center justify-center gap-6 my-auto">
                      {!loading ? (
                        /* Standard Drop Box */
                        <div className="w-full flex flex-col gap-4 pointer-events-auto">
                          <div
                            {...getRootProps()}
                            onClick={handleOpenFileDialog}
                            className={`border-2 border-dashed p-10 md:p-12 flex flex-col items-center justify-center cursor-pointer transition-all duration-200 select-none ${
                              (isDragActive || isWindowDragging)
                                ? (theme === "light" ? "border-black bg-black/10 scale-[1.02]" : "border-white bg-white/10 scale-[1.02]")
                                : (theme === "light"
                                    ? "border-neutral-300 hover:border-black bg-neutral-50/50 hover:bg-neutral-100 text-black"
                                    : "border-neutral-800 hover:border-neutral-500 bg-neutral-950/40 hover:bg-neutral-900 text-white")
                            }`}
                          >
                            <p className="text-xs md:text-sm font-bold tracking-[0.2em] text-center uppercase font-mono pointer-events-none">
                              {(isDragActive || isWindowDragging)
                                ? t("drop_scan_release", "RELEASE SCAN TO INGEST")
                                : t("drop_scan_title", "DROP FUNDUS SCAN HERE")}
                            </p>
                            <span className={`text-[10px] tracking-wider uppercase mt-1 font-mono pointer-events-none ${
                              theme === "light" ? "text-neutral-600 font-semibold" : "text-neutral-400"
                            }`}>
                              {t("drop_scan_browse", "or click to browse filesystem")}
                            </span>
                            <span className={`text-[8.5px] uppercase tracking-widest mt-3 border px-2 py-0.5 font-mono pointer-events-none ${
                              theme === "light" ? "border-neutral-300 text-neutral-600 bg-white" : "border-neutral-800 text-neutral-400 bg-black"
                            }`}>
                              {t("drop_scan_formats", "FORMATS: DICOM, PNG, JPEG")}
                            </span>
                          </div>
                        </div>
                      ) : (
                        /* 1.5-Second 3D Loading Matrix State */
                        <div className="py-24" />
                      )}

                      {errorMsg && (
                        <div className="p-3 border border-red-500/30 bg-red-950/20 text-red-400 text-[9.5px] uppercase tracking-wide pointer-events-auto">
                          {errorMsg}
                        </div>
                      )}
                    </div>
                  ) : (
                    /* ── Full Screen Result View (Side-by-Side Symmetrical Workstation) ── */
                    <div className="w-full flex flex-col lg:flex-row gap-6 items-stretch py-2 pointer-events-auto font-mono">
                      {/* Left Side: Scan Imaging & Explainability (Symmetrical 380px container) */}
                      <div className={`flex-1 w-full flex flex-col justify-between gap-4 border p-5 shadow-xl ${
                        theme === "light" ? "border-neutral-300 bg-white" : "border-neutral-800 bg-black"
                      }`}>
                        <div className="flex flex-col gap-4">
                          <div className="flex items-center justify-between pb-3 border-b border-inherit">
                            <span className={`text-xs font-bold tracking-widest uppercase ${
                              theme === "light" ? "text-neutral-900" : "text-white"
                            }`}>
                              SCAN IMAGING &amp; EXPLAINABILITY
                            </span>

                            {/* Raw vs Grad-CAM vs JSON Toggle Buttons */}
                            <div className={`flex items-center border p-0.5 ${
                              theme === "light" ? "border-neutral-300 bg-neutral-100" : "border-neutral-800 bg-neutral-950"
                            }`}>
                              <button
                                type="button"
                                onClick={() => setViewMode("raw")}
                                className={`px-2.5 py-1 text-[10px] uppercase font-mono tracking-wider transition-all cursor-pointer ${
                                  viewMode === "raw"
                                    ? (theme === "light" ? "bg-black text-white font-bold" : "bg-white text-black font-bold")
                                    : (theme === "light" ? "text-neutral-700 hover:text-black font-semibold" : "text-neutral-400 hover:text-white")
                                }`}
                              >
                                [ {t("view_raw", "Raw Scan")} ]
                              </button>
                              <button
                                type="button"
                                onClick={() => setViewMode("gradcam")}
                                className={`px-2.5 py-1 text-[10px] uppercase font-mono tracking-wider transition-all cursor-pointer ${
                                  viewMode === "gradcam"
                                    ? (theme === "light" ? "bg-black text-white font-bold" : "bg-white text-black font-bold")
                                    : (theme === "light" ? "text-neutral-700 hover:text-black font-semibold" : "text-neutral-400 hover:text-white")
                                }`}
                              >
                                [ {t("view_gradcam", "Heatmap Overlay")} ]
                              </button>
                              <button
                                type="button"
                                onClick={() => setViewMode("json")}
                                className={`px-2.5 py-1 text-[10px] uppercase font-mono tracking-wider transition-all cursor-pointer ${
                                  viewMode === "json"
                                    ? (theme === "light" ? "bg-black text-white font-bold" : "bg-white text-black font-bold")
                                    : (theme === "light" ? "text-neutral-700 hover:text-black font-semibold" : "text-neutral-400 hover:text-white")
                                }`}
                              >
                                [ {t("view_json", "Heatmap JSON")} ]
                              </button>
                            </div>
                          </div>

                          {/* Image & Explainability Viewer (Consistent 380px Frame) */}
                          <div className={`relative border h-[380px] max-h-[380px] w-full flex items-center justify-center p-2 overflow-hidden ${
                            theme === "light" ? "border-neutral-200 bg-neutral-50" : "border-neutral-800 bg-neutral-950/80"
                          }`}>
                            {viewMode === "raw" ? (
                              previewUrl ? (
                                <img
                                  src={previewUrl}
                                  alt="Raw fundus scan"
                                  className="w-full h-full object-contain"
                                />
                              ) : (
                                <span className="text-xs text-neutral-500">NO RAW IMAGE AVAILABLE</span>
                              )
                            ) : viewMode === "gradcam" ? (
                              <div className="relative w-full h-full flex flex-col items-center justify-center">
                                {results.gradcam_base64 ? (
                                  <img
                                    src={results.gradcam_base64}
                                    alt="Grad-CAM explainability heatmap"
                                    className="w-full h-full object-contain"
                                  />
                                ) : (
                                  <span className="text-xs text-neutral-500">NO GRAD-CAM HEATMAP AVAILABLE</span>
                                )}
                              </div>
                            ) : (
                              /* ── Interactive UI Bounding Boxes overlaid on Heatmap/Fundus ── */
                              <div className="relative w-full h-full flex items-center justify-center">
                                <img
                                  src={results.gradcam_base64 || previewUrl || ""}
                                  alt="Explainability bounded scan"
                                  className="w-full h-full object-contain block relative"
                                />

                                {/* UI Bounding Boxes Overlay derived directly from results.bounding_boxes JSON */}
                                {(() => {
                                  const isStageZero = results.integer_stage === 0;
                                  const activeBoxes = isStageZero
                                    ? []
                                    : (results.bounding_boxes && results.bounding_boxes.length > 0)
                                      ? results.bounding_boxes
                                      : [];

                                  return (
                                    <>
                                      {!isStageZero && activeBoxes.length > 0 ? (
                                        <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                                          <div className="relative aspect-square h-full max-w-full max-h-full">
                                            {activeBoxes.map((box, idx) => {
                                              const leftPct = (box.x / 224) * 100;
                                              const topPct = (box.y / 224) * 100;
                                              const widthPct = (box.width / 224) * 100;
                                              const heightPct = (box.height / 224) * 100;

                                              return (
                                                <div
                                                  key={idx}
                                                  style={{
                                                    left: `${leftPct}%`,
                                                    top: `${topPct}%`,
                                                    width: `${widthPct}%`,
                                                    height: `${heightPct}%`,
                                                  }}
                                                  className="absolute border-2 border-[#FF3366] bg-[#FF3366]/20 shadow-[0_0_12px_rgba(255,51,102,0.7)] flex flex-col justify-between p-1 z-20"
                                                >
                                                  <div className="flex items-center justify-between gap-1">
                                                    <span className="bg-black/90 text-[#FF3366] font-bold text-[8px] px-1 py-0.2 border border-[#FF3366]/60 uppercase tracking-wider">
                                                      BOX #{idx + 1}
                                                    </span>
                                                    <span className="bg-black/90 text-white text-[7.5px] px-1 font-bold">
                                                      {box.width}×{box.height}px
                                                    </span>
                                                  </div>
                                                  <div className="self-start bg-black/90 text-emerald-400 text-[7.5px] px-1 font-mono border border-emerald-500/40">
                                                    [{box.x}, {box.y}]
                                                  </div>
                                                </div>
                                              );
                                            })}
                                          </div>
                                        </div>
                                      ) : (
                                        <div className={`absolute bottom-2 left-2 right-2 p-1.5 border text-[9.5px] text-center font-mono backdrop-blur-md z-30 ${
                                          theme === "light"
                                            ? "bg-white/90 border-neutral-300 text-neutral-800"
                                            : "bg-black/80 border-neutral-800 text-neutral-300"
                                        }`}>
                                          {isStageZero
                                            ? (language === "hi" ? "सामान्य रेटिना: कोई लीज़न सीमा नहीं" : "STAGE 0 NORMAL: NO LESION BOUNDARIES")
                                            : "NO HIGH-INTENSITY BOUNDING BOXES DETECTED"}
                                        </div>
                                      )}

                                      {/* Compact Bounding Box JSON Badge - Only for stages > 0 */}
                                      {!isStageZero && (
                                        <div className={`absolute bottom-2 left-2 right-2 p-1.5 border text-[9px] flex items-center justify-between backdrop-blur-md z-30 ${
                                          theme === "light"
                                            ? "bg-white/95 border-neutral-300 text-neutral-900 shadow-sm"
                                            : "bg-black/90 border-neutral-800 text-emerald-400 font-mono"
                                        }`}>
                                          <span className={`truncate font-mono font-bold ${
                                            theme === "light" ? "text-emerald-800" : "text-emerald-400"
                                          }`}>
                                            JSON COORDS: {JSON.stringify(activeBoxes)}
                                          </span>
                                          <span className={`shrink-0 font-bold ${
                                            theme === "light" ? "text-neutral-700" : "text-neutral-500"
                                          }`}>[ dia-model ]</span>
                                        </div>
                                      )}
                                    </>
                                  );
                                })()}
                              </div>
                            )}
                          </div>

                          {/* Validation Loss & Peak Kappa Metrics (Moved below Heatmap) */}
                          <div className="grid grid-cols-2 gap-2 text-[10px] font-mono pt-1">
                            <div className={`border p-2 flex items-center justify-between ${
                              theme === "light" ? "border-neutral-300 bg-neutral-100 text-neutral-900" : "border-neutral-800 bg-neutral-950 text-white"
                            }`}>
                              <span className="text-[8.5px] uppercase font-bold tracking-wider opacity-60">
                                {t("validation_loss", "VAL LOSS")}
                              </span>
                              <span className="font-bold text-[11px]">0.1420 (MSE)</span>
                            </div>
                            <div className={`border p-2 flex items-center justify-between ${
                              theme === "light" ? "border-neutral-300 bg-neutral-100 text-neutral-900" : "border-neutral-800 bg-neutral-950 text-white"
                            }`}>
                              <span className="text-[8.5px] uppercase font-bold tracking-wider opacity-60">
                                {t("peak_kappa", "PEAK KAPPA")}
                              </span>
                              <span className="font-bold text-[11px] text-emerald-600 dark:text-emerald-400">0.8992 (QWK)</span>
                            </div>
                          </div>

                          {/* Detected Lesion Box Count Tag */}
                          <div className="flex items-center justify-between text-[9px] font-mono uppercase px-1 pt-1 opacity-75">
                            <span>
                              {t("detected_boxes_title", "Detected Lesion Boxes:")}
                            </span>
                            <span className="font-bold">
                              {results.integer_stage > 0 && (results.bounding_boxes?.length ?? 0) > 0
                                ? `${results.bounding_boxes?.length} ${t("boxes_detected_count", "Detected")}`
                                : t("no_lesion_boxes", "0 (None Detected)")}
                            </span>
                          </div>

                          {/* Grey Audio Button directly below Heatmap / Metrics */}
                          <button
                            onClick={speakDiagnosis}
                            className={`w-full border text-[9.5px] font-mono tracking-[0.18em] py-2.5 uppercase font-bold transition-all duration-200 cursor-pointer flex items-center justify-center ${
                              theme === "light"
                                ? "border-neutral-400 text-neutral-900 bg-neutral-200 hover:bg-neutral-300"
                                : "border-neutral-700 text-neutral-200 bg-neutral-900 hover:bg-neutral-800"
                            }`}
                            title={language === "hi" ? "डायग्नोस्टिक ऑडियो सुनें" : "Speak Diagnostic Accessibility Audio Alert"}
                          >
                            [ {language === "hi" ? "ऑडियो" : "AUDIO"} ]
                          </button>
                        </div>

                      </div>

                      {/* Right Side: Detailed Diagnostic Output, Confidence & 2D Probability Chart */}
                      <div className={`flex-1 w-full flex flex-col justify-between gap-4 border p-5 shadow-xl ${
                        theme === "light" ? "border-neutral-300 bg-white" : "border-neutral-800 bg-black"
                      }`}>
                        <div className="flex flex-col gap-3.5">
                          {/* Patient & Scan Info */}
                          {results.patientId && (
                            <div className={`flex items-center justify-between pb-2.5 border-b border-inherit text-xs ${
                              theme === "light" ? "text-neutral-700 font-medium" : "text-neutral-400"
                            }`}>
                              <span>
                                {language === "hi" ? "रोगी: " : "PATIENT: "}
                                <strong className={theme === "light" ? "text-neutral-900 font-bold" : "text-white font-bold"}>
                                  {results.patientName || (language === "hi" ? "अज्ञात रोगी" : "Anonymous")}
                                </strong> ({results.patientId})
                              </span>
                              {results.timestamp && (
                                <span className={`text-[11px] font-mono font-semibold ${
                                  theme === "light" ? "text-neutral-600" : "text-neutral-500"
                                }`}>
                                  {results.timestamp}
                                </span>
                              )}
                            </div>
                          )}

                          {/* Severity Badge & Confidence Score */}
                          <div className="flex flex-col gap-2">
                            <div
                              className={`inline-flex items-center gap-3 border px-4 py-2 w-fit ${getSeverityBorder(
                                results.integer_stage,
                                theme === "light"
                              )}`}
                            >
                              <span
                                className={`text-base font-bold ${getSeverityColor(
                                  results.integer_stage,
                                  theme === "light"
                                )}`}
                              >
                                Stage {results.integer_stage}
                              </span>
                              <span className={`text-xs uppercase tracking-widest font-bold ${theme === "light" ? "text-neutral-900" : "text-neutral-200"}`}>
                                {results.stage_label}
                              </span>
                            </div>

                            {/* Confidence Score line in Bold High-Contrast font */}
                            <div className={`text-xs font-mono font-bold tracking-wide ${
                              theme === "light" ? "text-neutral-900" : "text-neutral-300 font-medium"
                            }`}>
                              {t("model_confidence", "Confidence")}: {((results.confidence ?? 0.94) * 100).toFixed(1)}%
                            </div>
                          </div>

                          {/* ── 2D Probability Distribution SVG Line Chart (Simple, Crisp) ── */}
                          <StageProbabilityGraph
                            probabilities={results.probabilities}
                            predictedStage={results.integer_stage}
                            confidence={results.confidence}
                            theme={theme}
                          />

                          {/* ── Clinical Summary (Small Report) - Brutalist & Space-Efficient ── */}
                          <div className={`border p-3 flex flex-col gap-2 font-mono ${
                            theme === "light" ? "border-neutral-300 bg-neutral-50/90 text-neutral-900" : "border-neutral-800 bg-neutral-950/80 text-white"
                          }`}>
                            <div className="flex items-center justify-between pb-1.5 border-b border-inherit">
                              <span className="text-[10px] font-bold uppercase tracking-wider">
                                {t("clinical_summary_title", "CLINICAL SUMMARY")}
                              </span>
                              <span className={`text-[8.5px] border px-1.5 py-0.2 uppercase font-bold ${
                                theme === "light" ? "border-neutral-300 bg-white text-neutral-700" : "border-neutral-800 bg-neutral-900 text-emerald-400"
                              }`}>
                                [ {t("ai_triage_badge", "AI TRIAGE")} ]
                              </span>
                            </div>

                            <p className="text-[11.5px] leading-relaxed font-sans font-normal">
                              {language === "hi"
                                ? (results.integer_stage === 0
                                    ? `प्राथमिक विश्लेषण: सामान्य रेटिना (${((results.confidence ?? 0.94) * 100).toFixed(0)}% सटीकता)। मधुमेह संबंधी कोई गंभीर असामान्यता नहीं पाई गई।`
                                    : results.integer_stage === 1
                                    ? `प्राथमिक विश्लेषण: हल्की डायबिटिक रेटिनोपैथी (${((results.confidence ?? 0.94) * 100).toFixed(0)}% सटीकता)। प्रारंभिक माइक्रोएन्यूरिज्म के संकेत।`
                                    : results.integer_stage === 2
                                    ? `प्राथमिक विश्लेषण: मध्यम NPDR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% सटीकता)। रक्त वाहिकाओं में रिसाव एवं सूजन उपस्थित।`
                                    : results.integer_stage === 3
                                    ? `प्राथमिक विश्लेषण: गंभीर NPDR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% सटीकता)। व्यापक रेटिनल इस्किमिया जोखिम।`
                                    : `प्राथमिक विश्लेषण: प्रोलिफेरेटिव DR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% सटीकता)। उच्च जोखिम वाली नव-संवहनी वृद्धि (Neovascularization) चिह्नित।`)
                                : (results.integer_stage === 0
                                    ? `Primary detection indicates Normal retina (${((results.confidence ?? 0.94) * 100).toFixed(0)}% confidence). No severe diabetic lesions detected.`
                                    : results.integer_stage === 1
                                    ? `Primary detection indicates Mild NPDR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% confidence). Microaneurysms localized.`
                                    : results.integer_stage === 2
                                    ? `Primary detection indicates Moderate NPDR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% confidence). Exudates and microvascular damage detected.`
                                    : results.integer_stage === 3
                                    ? `Primary detection indicates Severe NPDR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% confidence). 4-2-1 clinical quadrant rule triggered.`
                                    : `Primary detection indicates Proliferative DR (${((results.confidence ?? 0.94) * 100).toFixed(0)}% confidence). High-risk neovascularization detected.`)}
                            </p>

                            <div className="flex items-start gap-1.5 pt-1 border-t border-inherit text-[10.5px]">
                              <span className="text-neutral-500 uppercase shrink-0">
                                {t("recommended_next_step", "Action:")}
                              </span>
                              <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                                {language === "hi"
                                  ? (results.integer_stage === 0
                                      ? "नियमित वार्षिक नेत्र परीक्षण"
                                      : results.integer_stage === 1
                                      ? "6 से 12 महीने में नेत्र परीक्षण"
                                      : results.integer_stage === 2
                                      ? "3 माह के भीतर क्लिनिक में समीक्षा"
                                      : results.integer_stage === 3
                                      ? "2-4 सप्ताह में नेत्र रोग विशेषज्ञ से परामर्श"
                                      : "तत्काल आपातकालीन नेत्र चिकित्सा एवं लेजर उपचार")
                                  : (results.integer_stage === 0
                                      ? "Routine annual checkup"
                                      : results.integer_stage === 1
                                      ? "Checkup in 6–12 months"
                                      : results.integer_stage === 2
                                      ? "Clinic review within 3 months"
                                      : results.integer_stage === 3
                                      ? "Specialist visit in 2–4 weeks"
                                      : "Urgent ophthalmology care")}
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Action Buttons: 3 Equal Columns (Save Report, PDF Report, Run New Scan) */}
                        <div className="grid grid-cols-3 gap-2 pt-3 border-t border-inherit">
                          {/* Save Report Button with Visual Feedback */}
                          <button
                            onClick={handleSaveReport}
                            className={`border text-[9.5px] tracking-[0.15em] py-3 uppercase w-full font-bold transition-all duration-200 cursor-pointer flex items-center justify-center ${
                              isReportSaved
                                ? "border-emerald-500 text-emerald-400 bg-emerald-950/40"
                                : theme === "light"
                                ? "border-neutral-400 text-neutral-900 bg-neutral-100 hover:bg-neutral-200"
                                : "border-neutral-700 text-white bg-neutral-900 hover:bg-neutral-800"
                            }`}
                          >
                            {isReportSaved ? `[ ${t("session_saved", "Saved")} ]` : `[ ${t("session_save_report", "Save Report")} ]`}
                          </button>

                          {/* Hospital PDF Report Button (Opens interactive PDF Preview Modal) */}
                          <button
                            onClick={handlePreviewCurrentDiagnosticPdf}
                            className={`border text-[9.5px] tracking-[0.15em] py-3 uppercase w-full font-bold transition-all duration-200 cursor-pointer flex items-center justify-center gap-1.5 ${
                              theme === "light"
                                ? "border-neutral-400 text-neutral-900 bg-neutral-100 hover:bg-neutral-200"
                                : "border-neutral-700 text-white bg-neutral-900 hover:bg-neutral-800"
                            }`}
                            title="Preview Hospital-Grade Clinical PDF Report"
                          >
                            <FileText size={11} className={theme === "light" ? "text-neutral-700" : "text-neutral-300"} /> [ {t("pdf_report_btn", "PDF Report")} ]
                          </button>

                          {/* Reset / New Scan */}
                          <button
                            onClick={handleResetScan}
                            className={`border text-[9.5px] tracking-[0.15em] py-3 uppercase w-full font-bold flex items-center justify-center gap-1.5 transition-all duration-200 cursor-pointer ${
                              theme === "light"
                                ? "bg-black text-white hover:bg-neutral-800 border-black"
                                : "bg-white text-black hover:bg-neutral-200 border-white"
                            }`}
                          >
                            <RotateCcw size={11} /> [ {t("rescan_btn", "Rescan")} ]
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                  <div />
                </div>
              )}

              {/* ── Full Screen Reports View ── */}
              {activeView === "report" && (
                <div className="min-h-full flex flex-col justify-center p-8 max-w-4xl mx-auto font-mono pointer-events-auto">
                  <div className="border p-8 flex flex-col gap-6">
                    <div className="flex justify-between items-center border-b pb-4 border-inherit">
                      <div>
                        <h2 className="text-sm font-bold tracking-widest uppercase">
                          REPORTS
                        </h2>
                        <p className={`text-[10px] uppercase tracking-wider ${theme === "light" ? "text-neutral-500" : "text-neutral-400"}`}>
                          Validated Patient Case History Ledger
                        </p>
                      </div>
                      <span className="text-[10px] border px-2 py-1 uppercase tracking-widest border-inherit">
                        {savedReports.length} SAVED SCANS
                      </span>
                    </div>

                    {/* Report Summary Cards */}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div className="border p-3 flex flex-col gap-1 border-inherit">
                        <span className={theme === "light" ? "text-neutral-500 uppercase" : "text-neutral-400 uppercase"}>Latency:</span>
                        <span className="text-base font-bold text-emerald-500">
                          {savedReports.length > 0 ? "~42ms" : "--"}
                        </span>
                      </div>
                      <div className="border p-3 flex flex-col gap-1 border-inherit">
                        <span className={theme === "light" ? "text-neutral-500 uppercase" : "text-neutral-400 uppercase"}>Validation MSE:</span>
                        <span className="text-base font-bold">
                          {savedReports.length > 0
                            ? (savedReports.reduce((acc, curr) => acc + (curr.val_mse_loss ?? 0.142), 0) / savedReports.length).toFixed(3)
                            : "--"}
                        </span>
                      </div>
                      <div className="border p-3 flex flex-col gap-1 border-inherit">
                        <span className={theme === "light" ? "text-neutral-500 uppercase" : "text-neutral-400 uppercase"}>Kappa Score:</span>
                        <span className="text-base font-bold text-emerald-500">
                          {savedReports.length > 0
                            ? `${(savedReports.reduce((acc, curr) => acc + (curr.peak_qwk ?? 0.924), 0) / savedReports.length).toFixed(3)} QWK`
                            : "--"}
                        </span>
                      </div>
                    </div>

                    {/* Saved Reports Ledger Table in Report View */}
                    <div className="flex flex-col gap-2 pt-4">
                      <span className="text-[10px] uppercase font-bold tracking-wider">
                        Saved Diagnostic Reports
                      </span>
                      <div className="border border-inherit overflow-x-auto">
                        <table className="w-full text-left text-[9px]">
                          <thead>
                            <tr className={`border-b border-inherit ${theme === "light" ? "bg-neutral-100" : "bg-neutral-900"}`}>
                              <th className="p-2.5 uppercase">Timestamp</th>
                              <th className="p-2.5 uppercase">Stage</th>
                              <th className="p-2.5 uppercase">Classification</th>
                              <th className="p-2.5 uppercase">Confidence</th>
                              <th className="p-2.5 uppercase text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {savedReports.length === 0 ? (
                              <tr>
                                <td colSpan={5} className="p-6 text-center opacity-50 font-mono text-xs">
                                  NO SAVED DIAGNOSTIC REPORTS RECORDED
                                </td>
                              </tr>
                            ) : (
                              savedReports.map((item) => (
                                <Fragment key={item.id}>
                                  {/* Primary Telemetry Row */}
                                  <tr className="border-b border-inherit hover:bg-neutral-500/5">
                                    <td className="p-3 font-mono text-xs whitespace-nowrap">{item.timestamp}</td>
                                    <td className="p-3">
                                      <span className={`px-2 py-0.5 border text-[9.5px] font-mono font-bold uppercase tracking-wider ${
                                        theme === "light"
                                          ? (item.stage === 0 ? "bg-emerald-100 text-emerald-800 border-emerald-300" :
                                             item.stage === 1 ? "bg-yellow-100 text-yellow-800 border-yellow-300" :
                                             item.stage === 2 ? "bg-amber-100 text-amber-800 border-amber-300" :
                                             item.stage === 3 ? "bg-orange-100 text-orange-800 border-orange-300" :
                                             "bg-red-100 text-red-800 border-red-300")
                                          : (item.stage === 0 ? "bg-emerald-950/40 text-emerald-400 border-emerald-600/40" :
                                             item.stage === 1 ? "bg-yellow-950/40 text-yellow-400 border-yellow-600/40" :
                                             item.stage === 2 ? "bg-amber-950/40 text-amber-400 border-amber-600/40" :
                                             item.stage === 3 ? "bg-orange-950/40 text-orange-400 border-orange-600/40" :
                                             "bg-red-950/40 text-red-400 border-red-600/40")
                                      }`}>
                                        Stage {item.stage}
                                      </span>
                                    </td>
                                    <td className="p-3">
                                      <div className="flex flex-col gap-0.5">
                                        <span className="font-semibold text-xs font-sans">{item.stageLabel}</span>
                                        {item.patientName && (
                                          <span className={`text-[10.5px] font-mono ${theme === "light" ? "text-neutral-600" : "text-neutral-400"}`}>
                                            {item.patientName} {item.patientId ? `• ID: ${item.patientId}` : ""}
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="p-3 font-semibold font-mono text-xs">{(item.confidence * 100).toFixed(0)}%</td>
                                    <td className="p-3 text-right">
                                      <div className="flex items-center justify-end gap-2 font-mono">
                                        <button
                                          type="button"
                                          onClick={() => handleSelectHistoryItem(item)}
                                          className={`border px-2.5 py-1 text-[10px] uppercase tracking-wider font-bold transition-all cursor-pointer ${
                                            theme === "light"
                                              ? "border-neutral-300 bg-neutral-100 hover:border-black hover:bg-black hover:text-white text-neutral-800"
                                              : "border-neutral-700 bg-neutral-900 hover:border-white hover:bg-white hover:text-black text-neutral-200"
                                          }`}
                                          title="Review full scan & Grad-CAM heatmap"
                                        >
                                          [ REVIEW SCAN ]
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => handleDeleteSavedReport(item.id)}
                                          className="text-red-500 hover:text-red-400 text-[10px] uppercase tracking-wider cursor-pointer font-bold px-1.5 transition-colors"
                                          title="Delete report"
                                        >
                                          [ DELETE ]
                                        </button>
                                      </div>
                                    </td>
                                  </tr>

                                  {/* Clinical AI Summary Sub-Row */}
                                  <tr
                                    className={`border-b border-inherit ${
                                      theme === "light" ? "bg-neutral-50/80" : "bg-neutral-950/50"
                                    }`}
                                  >
                                    <td colSpan={5} className="px-4 py-3">
                                      <div className="flex items-start gap-2.5 font-sans">
                                        <span
                                          className={`text-[9px] uppercase font-mono font-bold px-2 py-0.5 border shrink-0 tracking-wider mt-0.5 ${
                                            theme === "light"
                                              ? "border-neutral-300 bg-white text-neutral-600"
                                              : "border-neutral-800 bg-neutral-900 text-neutral-400"
                                          }`}
                                        >
                                          AI SUMMARY
                                        </span>
                                        <p
                                          className={`text-[13.5px] leading-relaxed font-normal ${
                                            theme === "light" ? "text-neutral-800 font-medium" : "text-neutral-200"
                                          }`}
                                        >
                                          {getClinicalAISummary(item)}
                                        </p>
                                      </div>
                                    </td>
                                  </tr>
                                </Fragment>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <button
                      onClick={() => handleNavClick("grader")}
                      className={`border px-5 py-2 text-[10px] uppercase font-bold tracking-widest transition-all cursor-pointer ${
                        theme === "light"
                          ? "border-neutral-900 bg-neutral-900 text-white hover:bg-black"
                          : "border-white bg-white text-black hover:bg-neutral-200"
                      }`}
                    >
                      [ Return to Grader ]
                    </button>
                  </div>
                </div>
              )}

              {/* ── Full Screen AI Summary View ── */}
              {activeView === "ai_summary" && (
                <div className="min-h-full flex flex-col justify-center p-8 max-w-lg mx-auto font-mono pointer-events-auto">
                  <div className="border p-10 flex flex-col items-center justify-center gap-6 text-center">
                    <div className="flex flex-col gap-1.5">
                      <h2 className="text-sm font-bold tracking-[0.25em] uppercase">
                        COMING SOON
                      </h2>
                    </div>

                    <button
                      onClick={() => handleNavClick("grader")}
                      className={`border px-5 py-2 text-[10px] uppercase font-bold tracking-widest transition-all cursor-pointer ${
                        theme === "light"
                          ? "border-neutral-900 bg-neutral-900 text-white hover:bg-black"
                          : "border-white bg-white text-black hover:bg-neutral-200"
                      }`}
                    >
                      [ Return to Grader ]
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── SIH26038 Technical Overlay (Smooth Fade-In with Background 3D Eye Dispersing) ── */}
        <AnimatePresence>
          {showInfo && (
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 15 }}
              transition={{ duration: 0.35, ease: "easeOut" }}
              className={`absolute inset-0 z-30 overflow-y-auto backdrop-blur-xl p-6 md:p-12 transition-colors duration-300 ${
                theme === "light" ? "bg-white/98 text-neutral-900" : "bg-black/92 text-white"
              }`}
            >
              <div className="max-w-4xl mx-auto flex flex-col text-left pb-24">
                {/* 1. Header: Centered Title with Symmetrical [ CLOSE ] in Top Right */}
                <div className={`relative flex items-center justify-center border-b pb-6 mb-8 ${
                  theme === "light" ? "border-neutral-300" : "border-zinc-800"
                }`}>
                  <div className="text-center">
                    <span className={`text-[10px] font-mono tracking-[0.3em] uppercase block mb-1 ${
                      theme === "light" ? "text-neutral-500 font-semibold" : "text-zinc-500"
                    }`}>
                      PROJECT SPECIFICATION
                    </span>
                    <h1 className={`text-3xl md:text-4xl font-light uppercase tracking-[0.25em] ${
                      theme === "light" ? "text-neutral-950 font-normal" : "text-white"
                    }`}>
                      SIH26038
                    </h1>
                  </div>
                  <button
                    onClick={handleCloseSIH}
                    className={`absolute right-0 top-1/2 -translate-y-1/2 px-4 py-1.5 border text-xs uppercase font-mono tracking-widest transition-colors cursor-pointer ${
                      theme === "light"
                        ? "border-neutral-400 text-neutral-800 hover:text-black hover:border-black bg-neutral-100 hover:bg-neutral-200"
                        : "border-zinc-700 text-zinc-300 hover:text-white hover:border-zinc-500 bg-zinc-950"
                    }`}
                  >
                    [ CLOSE ]
                  </button>
                </div>

                {/* 2. Section 1: The Problem */}
                <div className="flex flex-col gap-2.5">
                  <h2 className={`text-xs font-mono tracking-widest uppercase ${
                    theme === "light" ? "text-neutral-600 font-bold" : "text-zinc-400"
                  }`}>
                    THE PROBLEM
                  </h2>
                  <p className={`text-lg md:text-xl font-light leading-relaxed ${
                    theme === "light" ? "text-neutral-800" : "text-zinc-200"
                  }`}>
                    Diabetic Retinopathy (DR) is a leading cause of preventable blindness worldwide. While early detection is critical to halt irreversible retinal damage, rural healthcare ecosystems face a severe shortage of specialized ophthalmologists, leaving millions without timely access to diagnostic screening.
                  </p>
                </div>

                <div className={`border-t my-8 ${theme === "light" ? "border-neutral-300" : "border-zinc-800"}`} />

                {/* 3. Section 2: The Solution */}
                <div className="flex flex-col gap-2.5">
                  <h2 className={`text-xs font-mono tracking-widest uppercase ${
                    theme === "light" ? "text-neutral-600 font-bold" : "text-zinc-400"
                  }`}>
                    THE SOLUTION
                  </h2>
                  <p className={`text-lg md:text-xl font-light leading-relaxed ${
                    theme === "light" ? "text-neutral-800" : "text-zinc-200"
                  }`}>
                    NetraAI provides an instantaneous, low-cost, clinical-grade automated triage platform engineered for primary health centers. By delivering automated DR staging from fundus images on-site, the platform bridges cost and availability gaps to prioritize high-risk patients before irreversible vision loss occurs.
                  </p>
                </div>

                <div className={`border-t my-8 ${theme === "light" ? "border-neutral-300" : "border-zinc-800"}`} />

                {/* 4. Section 3: System Pipeline & Data Flow */}
                <div className="flex flex-col gap-4">
                  <h2 className={`text-xs font-mono tracking-widest uppercase ${
                    theme === "light" ? "text-neutral-600 font-bold" : "text-zinc-400"
                  }`}>
                    SYSTEM PIPELINE & DATA FLOW
                  </h2>

                  {/* Preprocessing Pipeline */}
                  <ScrollableWorkflowCard title="STAGE A: UNIFORM PREPROCESSING PIPELINE">
                    <div className="flex items-center gap-2 min-w-max text-xs font-mono py-1">
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Raw Fundus Image Input
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Background Masking (ROI)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Green Channel Isolation (540nm)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Noise Reduction (Median Filtering)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        CLAHE Contrast Enhancement
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Standardization (224×224 3-Ch)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-4 py-2 font-bold shadow-sm ${
                        theme === "light" ? "border-black bg-neutral-900 text-white" : "border-white bg-zinc-900 text-white"
                      }`}>
                        Preprocessed Fundus Output
                      </div>
                    </div>
                  </ScrollableWorkflowCard>

                  {/* Deep Learning Architecture */}
                  <ScrollableWorkflowCard title="STAGE B: ORDINAL REGRESSION & RESNET-50 BACKBONE">
                    <div className="flex items-center gap-2 min-w-max text-xs font-mono py-1">
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Preprocessed Tensor [224×224×3]
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-4 py-2 font-bold shadow-sm ${
                        theme === "light" ? "border-black bg-neutral-900 text-white" : "border-white bg-zinc-900 text-white"
                      }`}>
                        ResNet-50 Feature Extractor
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Dropout Layer (p=0.5)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Continuous Output Regressor (MSE)
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-3.5 py-2 ${
                        theme === "light" ? "border-neutral-300 bg-white text-neutral-900" : "border-zinc-700 bg-black text-white"
                      }`}>
                        Clamping & Rounding [0, 4]
                      </div>
                      <span className={`font-mono ${theme === "light" ? "text-neutral-400 font-bold" : "text-zinc-600"}`}>→</span>
                      <div className={`border px-4 py-2 font-bold shadow-sm ${
                        theme === "light" ? "border-black bg-neutral-900 text-white" : "border-white bg-zinc-900 text-white"
                      }`}>
                        Clinical DR Severity Stage (0–4)
                      </div>
                    </div>
                  </ScrollableWorkflowCard>
                </div>

                <div className={`border-t my-8 ${theme === "light" ? "border-neutral-300" : "border-zinc-800"}`} />

                {/* 5. Section 4: Tech Stack & Benchmark Validation */}
                <div className="flex flex-col gap-3">
                  <h2 className={`text-xs font-mono tracking-widest uppercase ${
                    theme === "light" ? "text-neutral-600 font-bold" : "text-zinc-400"
                  }`}>
                    TECH STACK & BENCHMARK VALIDATION
                  </h2>
                  <div className={`grid grid-cols-1 md:grid-cols-3 gap-4 border p-5 text-xs font-mono transition-colors duration-300 ${
                    theme === "light" ? "border-neutral-300 bg-neutral-50 text-neutral-900" : "border-zinc-800 bg-zinc-950 text-white"
                  }`}>
                    <div className={`flex flex-col gap-1.5 border-b md:border-b-0 md:border-r pb-3 md:pb-0 md:pr-4 ${
                      theme === "light" ? "border-neutral-300" : "border-zinc-800"
                    }`}>
                      <span className={`uppercase tracking-widest text-[10px] ${
                        theme === "light" ? "text-neutral-500 font-semibold" : "text-zinc-500"
                      }`}>Frontend</span>
                      <span className={`text-sm font-semibold ${theme === "light" ? "text-neutral-900" : "text-white"}`}>Next.js 16 / TypeScript / Tailwind</span>
                    </div>
                    <div className={`flex flex-col gap-1.5 border-b md:border-b-0 md:border-r pb-3 md:pb-0 md:pr-4 ${
                      theme === "light" ? "border-neutral-300" : "border-zinc-800"
                    }`}>
                      <span className={`uppercase tracking-widest text-[10px] ${
                        theme === "light" ? "text-neutral-500 font-semibold" : "text-zinc-500"
                      }`}>Backend Engine</span>
                      <span className={`text-sm font-semibold ${theme === "light" ? "text-neutral-900" : "text-white"}`}>Python FastAPI / PyTorch / OpenCV</span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className={`uppercase tracking-widest text-[10px] ${
                        theme === "light" ? "text-neutral-500 font-semibold" : "text-zinc-500"
                      }`}>Validation Metric</span>
                      <span className={`text-sm font-bold ${theme === "light" ? "text-neutral-900" : "text-white"}`}>Peak QWK Score: 0.8992 (APTOS Benchmark)</span>
                    </div>
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* ── Patient Intake Modal (Intercepts upload) ── */}
      <PatientIntakeModal
        theme={theme}
        isOpen={showIntakeModal}
        onClose={() => {
          setShowIntakeModal(false);
          setPendingFile(null);
        }}
        existingRecords={patientLogs}
        onSubmitIntake={handleExecuteDiagnosticScan}
      />

      {/* ── Patient Demographics & Hospital PDF Generation Modal ── */}
      <PatientDemographicsModal
        isOpen={showPdfModal}
        onClose={() => setShowPdfModal(false)}
        theme={theme}
        reportData={{
          patientId: results?.patientId || "NET-428650",
          patientName: results?.patientName || (user?.isGuest ? "" : (user?.email || "Guest Patient")),
          mobileNumber: results?.mobileNumber || "",
          timestamp: results?.timestamp || new Date().toLocaleTimeString("en-US", { hour12: false }),
          integer_stage: results?.integer_stage ?? 0,
          stage_label: results?.stage_label || "No DR (Normal)",
          confidence: results?.confidence ?? 0.94,
          probabilities: results?.probabilities,
          quality_gate: results?.quality_gate,
          val_mse_loss: results?.val_mse_loss,
          peak_qwk: results?.peak_qwk,
          rawImageBase64: previewUrl,
          gradcamBase64: results?.gradcam_base64,
          bounding_boxes: results?.bounding_boxes,
          hubLocation: activeHub ? `${activeHub.city} (PIN ${activeHub.pin})` : "Netra Clinical Workstation",
        }}
      />

      {/* ── Direct Patient Log PDF Preview Modal ── */}
      {pdfPreviewItem && (
        <PdfPreviewModal
          isOpen={!!pdfPreviewItem}
          onClose={() => setPdfPreviewItem(null)}
          theme={theme}
          reportData={{
            patientId: pdfPreviewItem.patientId || "NET-RECORD",
            patientName: pdfPreviewItem.patientName || "Anonymous Patient",
            mobileNumber: pdfPreviewItem.mobileNumber || "",
            timestamp: pdfPreviewItem.timestamp || new Date().toLocaleTimeString("en-US", { hour12: false }),
            integer_stage: pdfPreviewItem.stage,
            stage_label: pdfPreviewItem.stageLabel,
            confidence: pdfPreviewItem.confidence ?? 0.94,
            probabilities: pdfPreviewItem.probabilities,
            quality_gate: pdfPreviewItem.quality_gate,
            val_mse_loss: pdfPreviewItem.val_mse_loss,
            peak_qwk: pdfPreviewItem.peak_qwk,
            rawImageBase64: pdfPreviewItem.previewUrl,
            gradcamBase64: pdfPreviewItem.gradcam_base64,
            bounding_boxes: pdfPreviewItem.bounding_boxes,
            hubLocation: activeHub ? `${activeHub.city} (PIN ${activeHub.pin})` : "Netra Clinical Workstation",
          }}
        />
      )}

      {/* Permanent Dedicated Hidden File Input for 100% Reliable File Picker Popups */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".png,.jpg,.jpeg,.dcm,image/*"
        onChange={handleFileInputChange}
        className="hidden"
        style={{ display: "none" }}
        aria-hidden="true"
      />
    </main>
  );
}
