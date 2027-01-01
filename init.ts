import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { CATALOGS, LOCALES } from "./i18n.ts"

// OpenCode Free Unlimited — GUI half (server half is index.ts in the same folder).
//
// UI (all strings are localized through locales/en.json + locales/ru.json):
// - Composer pill "OpenCode Free · NN%": context indicator, reset & continue (same chat; new chat
//   with a brief only as a fallback), quick account switch, accounts, add account, auto-reset toggle.
// - Settings page "OpenCode Free": active account, cooldown-aware account list, buttons, single-chat
//   mode, cooldown mode/duration, full disable. Fallback brief settings + preview appear only when
//   single-chat continuation is turned off.
// - Slash commands: /reset-limit (server), /rotate-account, /accounts, /add-account,
//   /auto-reset on|off.
// - Palette: reset (mod+alt+r), settings (mod+alt+a), rotate, disable.
// - Auto-opens continuation chats (title ends with "— продолжение HH:MM · account") + toast/notification.

const RPC = "opencode-free-limit"
const CONTINUATION_RE = / — продолжение \d{2}:\d{2}(?: · (.+))?$/

const COOLDOWN_OPTIONS = [0, 60, 120, 240, 480, 720, 1440]
const COOLDOWN_MODE_OPTIONS = ["smart", "learned", "estimate", "off"] as const

function unwrap(res: any): any {
  const j = res?.json
  if (j && typeof j === "object" && "data" in j) return j.data
  if (j && typeof j === "object" && "output" in j) return j.output
  return j ?? {}
}

export default plugin.defineWindow((ctx) => {
  const Toast = ctx.GetService("Toast")
  const Tabs = ctx.GetService("Tabs")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const Notifications = ctx.GetService("Notifications")
  const Store = ctx.GetService("Store")
  const Layout = ctx.GetService("Layout")
  const Dialog = ctx.GetService("Dialog")
  const I18n = ctx.GetService("I18n")

  // Selected GUI language: "auto" follows the OpenCode interface language, otherwise a locale id
  // from i18n.ts (en, ru, de, es, zh). Unknown languages fall back to English.
  let currentLanguage = "auto"
  const appLocaleId = (): string => {
    try {
      const info: any = (I18n as any).Locale?.()
      const id = String(info?.id ?? info ?? "").toLowerCase()
      if (id) return id
    } catch {}
    try {
      const nav = String((globalThis as any)?.navigator?.language ?? "").toLowerCase()
      if (nav) return nav
    } catch {}
    return "en"
  }
  const effectiveLocale = (): string => {
    const raw = String(currentLanguage || "auto")
    const id = (raw === "auto" ? appLocaleId() : raw).toLowerCase()
    if (CATALOGS[id]) return id
    const base = id.split("-")[0]
    if (CATALOGS[base]) return base
    return "en"
  }
  const T = (key: string, args?: Record<string, any>): string => {
    const lang = effectiveLocale()
    let s: any = CATALOGS[lang]?.[key] ?? CATALOGS.en?.[key] ?? key
    if (typeof s !== "string") s = key
    if (args) {
      for (const k of Object.keys(args)) {
        const v = args[k]
        s = s.split("{{" + k + "}}").join(v === undefined || v === null ? "" : String(v))
      }
    }
    return s
  }
  const N = (value: number): string => {
    try {
      return I18n.Number(value)
    } catch {
      return String(value)
    }
  }
  const D = (ms: number, style: string): string => {
    try {
      return I18n.Date(ms, style)
    } catch {
      return new Date(ms).toLocaleString()
    }
  }

  const auto = Store.Value("auto-reset", true)
  const changed = ctx.CreateSignal()

  const state: any = {
    loaded: false,
    active: "",
    accountCount: 0,
    accounts: [] as any[],
    busy: false,
    rotating: false,
    adding: false,
    removing: "",
    removeTarget: null as any,
    confirmDisable: false,
    handoffBudgetChars: 24000,
    includeGitStatus: true,
    maxAutoResetChain: 0,
    singleChat: true,
    notifyOnReset: true,
    language: "auto",
    cooldownMinutes: 480,
    cooldownMode: "smart",
    notice: null as any,
    // context indicator / brief info for the routed session
    ctxSession: "",
    ctxTokens: 0,
    ctxLimit: 0,
    ctxPercent: 0,
    briefExists: false,
    briefChars: 0,
    briefTokens: 0,
    briefSavedAt: 0,
    briefSource: "none",
    briefText: "",
  }
  const announced = new Set<string>()
  let pill: any = null
  let ctxPending = ""
  let refreshTimer: any = null
  let lastNoticeID = ""

  const refreshUi = () => {
    try {
      changed.Fire()
    } catch {}
    try {
      pill?.Refresh()
    } catch {}
  }

  const errorToast = (title: string, detail?: any) => {
    try {
      Toast.Error(title, String(detail ?? ""))
    } catch {}
  }

  // ---- continuation chat announce (deduped between event and RPC caller) ----
  const announceContinuation = (id: string, account: string) => {
    if (!id || announced.has(id)) return
    announced.add(id)
    try {
      Tabs.Open({ sessionId: id, focus: true })
    } catch (e) {
      console.error("opencode-free-limit: Tabs.Open failed", e)
    }
    Toast.Success(
      T("toast.limitResetNewTitle"),
      account ? T("toast.limitResetNewDesc", { account }) : T("toast.accountSwitched"),
    )
    if (state.notifyOnReset !== false) {
      try {
        Notifications.Notify({
          title: T("notify.resetTitle"),
          body: account ? T("notify.resetBodyNew", { account }) : T("notify.resetBodyGeneric"),
          sessionId: id,
        })
      } catch {}
    }
  }

  // ---- same-chat reset announce: no new tab is opened, the current chat just continues ----
  const announceSameChat = (id: string, account: string) => {
    Toast.Success(
      T("toast.limitResetSameTitle"),
      account ? T("toast.limitResetSameDesc", { account }) : T("toast.accountSwitched"),
    )
    if (state.notifyOnReset !== false) {
      try {
        Notifications.Notify({
          title: T("notify.resetTitle"),
          body: account ? T("notify.resetBodySame", { account }) : T("notify.resetBodyGeneric"),
          sessionId: id,
        })
      } catch {}
    }
  }

  try {
    Server.OnEvent("session.created", { allServers: true }).Connect(async (event: any) => {
      try {
        const raw = event?.data?.session ?? event?.data?.info ?? event?.data
        const id = raw?.id ?? raw?.sessionID ?? event?.data?.sessionID
        let title = String(raw?.title ?? event?.data?.title ?? "")
        if (!id) return
        if (!title) {
          const r = await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(id)}`)
          if (r.ok) title = String(unwrap(r)?.title ?? "")
        }
        const m = CONTINUATION_RE.exec(title)
        if (!m) return
        announceContinuation(String(id), m[1] ?? "")
      } catch (e) {
        console.error("opencode-free-limit: session.created handler failed", e)
      }
    })
  } catch (e) {
    console.error("opencode-free-limit: OnEvent failed", e)
  }

  // ---- state sync ----
  const refreshContext = async (sessionID?: string) => {
    const sid = String(sessionID ?? Sessions.Routed()?.id ?? "")
    try {
      const r = await Server.RpcAsync(RPC, "context", sid ? { sessionID: sid } : {})
      if (!r.ok) return
      const c = unwrap(r)
      state.ctxSession = sid
      state.ctxTokens = Number(c?.tokens ?? 0)
      state.ctxLimit = Number(c?.limit ?? 0)
      state.ctxPercent = Number(c?.percent ?? 0)
      state.briefExists = !!c?.briefExists
      state.briefChars = Number(c?.briefChars ?? 0)
      state.briefTokens = Number(c?.briefTokens ?? 0)
      state.briefSavedAt = Number(c?.briefSavedAt ?? 0)
      state.briefSource = String(c?.briefSource ?? "none")
      refreshUi()
    } catch {}
  }

  const refreshStatus = async (notify = false) => {
    try {
      const [stRes, acRes, setRes] = await Promise.all([
        Server.RpcAsync(RPC, "status", {}),
        Server.RpcAsync(RPC, "accounts", {}),
        Server.RpcAsync(RPC, "getSettings", {}),
      ])
      if (setRes.ok) {
        const s = unwrap(setRes)
        if (typeof s?.handoffBudgetChars === "number") state.handoffBudgetChars = s.handoffBudgetChars
        if (typeof s?.includeGitStatus === "boolean") state.includeGitStatus = s.includeGitStatus
        if (typeof s?.maxAutoResetChain === "number") state.maxAutoResetChain = s.maxAutoResetChain
        if (typeof s?.singleChat === "boolean") state.singleChat = s.singleChat
        if (typeof s?.notifyOnReset === "boolean") state.notifyOnReset = s.notifyOnReset
        if (typeof s?.language === "string") {
          state.language = s.language
          currentLanguage = s.language
        }
        if (typeof s?.cooldownMinutes === "number") state.cooldownMinutes = s.cooldownMinutes
        if (typeof s?.cooldownMode === "string") state.cooldownMode = s.cooldownMode
      }
      let notice: any = null
      if (stRes.ok) {
        const st = unwrap(stRes)
        state.active = String(st?.active ?? state.active)
        state.accountCount = Number(st?.accountCount ?? state.accountCount)
        if (typeof st?.autoReset === "boolean") {
          state.autoReset = st.autoReset
          if (auto.Get() !== st.autoReset) auto.Set(st.autoReset)
        }
        if (typeof st?.singleChat === "boolean") state.singleChat = st.singleChat
        if (typeof st?.notifyOnReset === "boolean") state.notifyOnReset = st.notifyOnReset
        if (typeof st?.cooldownMinutes === "number") state.cooldownMinutes = st.cooldownMinutes
        if (typeof st?.cooldownMode === "string") state.cooldownMode = st.cooldownMode
        notice = st?.notice ?? null
      }
      if (acRes.ok) {
        const ac = unwrap(acRes)
        state.accounts = Array.isArray(ac?.accounts) ? ac.accounts : []
        state.active = String(ac?.active ?? state.active)
        state.accountCount = state.accounts.length
      }
      state.loaded = !!(stRes.ok || acRes.ok)
      refreshUi()
      if (notice) handleNotice(notice)
      void refreshContext()
      if (notify && state.loaded)
        Toast.Info(T("toast.accountsRefreshed"), state.active ? T("toast.activeAccount", { account: state.active }) : "")
      if (notify && !state.loaded) errorToast(T("toast.refreshFailed"), stRes.error ?? acRes.error ?? "")
    } catch (e) {
      if (notify) errorToast(T("toast.refreshFailed"), e)
    }
  }

  // Refresh on server events, debounced.
  const scheduleRefresh = () => {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refreshStatus(false)
    }, 700)
  }
  try {
    Server.OnEvent("session.execution.", { allServers: true }).Connect(() => scheduleRefresh())
  } catch {}
  try {
    Server.OnEvent("credential.", { allServers: true }).Connect(() => scheduleRefresh())
  } catch {}
  try {
    // RPC event emitted by the server when a notice (all accounts cooling / retry limit) appears.
    Server.OnEvent("rpc.opencode-free-limit.", { allServers: true }).Connect(() => scheduleRefresh())
  } catch {}
  try {
    // Quiet periodic refresh keeps cooldowns, the settings summary and notices up to date.
    setInterval(() => {
      if (!state.loaded) return
      void refreshStatus(false)
    }, 15_000)
  } catch {}

  const applyAutoReset = async (enabled: boolean) => {
    auto.Set(enabled)
    state.autoReset = enabled
    refreshUi()
    const r = await Server.RpcAsync(RPC, "setAutoReset", { enabled })
    if (!r.ok) errorToast(T("toast.settingFailed"), r.error)
    return r.ok
  }

  const applySettingsPatch = async (patch: Record<string, any>, okTitle: string, okDetail?: string) => {
    try {
      const r = await Server.RpcAsync(RPC, "setSettings", patch)
      if (!r.ok) {
        errorToast(T("toast.settingFailed"), r.error)
        return false
      }
      const s = unwrap(r)
      if (typeof s?.handoffBudgetChars === "number") state.handoffBudgetChars = s.handoffBudgetChars
      if (typeof s?.includeGitStatus === "boolean") state.includeGitStatus = s.includeGitStatus
      if (typeof s?.maxAutoResetChain === "number") state.maxAutoResetChain = s.maxAutoResetChain
      if (typeof s?.singleChat === "boolean") state.singleChat = s.singleChat
      if (typeof s?.notifyOnReset === "boolean") state.notifyOnReset = s.notifyOnReset
      if (typeof s?.language === "string") {
        state.language = s.language
        currentLanguage = s.language
      }
      if (typeof s?.cooldownMinutes === "number") state.cooldownMinutes = s.cooldownMinutes
      if (typeof s?.cooldownMode === "string") state.cooldownMode = s.cooldownMode
      refreshUi()
      Toast.Info(okTitle, okDetail ?? "")
      return true
    } catch (e) {
      errorToast(T("toast.settingFailed"), e)
      return false
    }
  }

  const toggleAutoReset = async () => {
    const next = !auto.Get()
    if (await applyAutoReset(next)) {
      Toast.Info(
        next ? T("toast.autoOnTitle") : T("toast.autoOffTitle"),
        next ? (state.singleChat ? T("toast.autoOnDescSame") : T("toast.autoOnDescNew")) : T("toast.autoOffDesc"),
      )
    }
  }

  const cooldownLabel = (minutes: number): string => {
    if (!minutes) return T("cooldown.off")
    if (minutes % 60 === 0) return T("cooldown.hours", { n: N(minutes / 60) })
    return T("cooldown.minutes", { n: N(minutes) })
  }

  const cooldownModeLabel = (mode: string): string => {
    const m = String(mode || "smart")
    const key = COOLDOWN_MODE_OPTIONS.includes(m as any) ? m : "smart"
    return T("cooldownMode." + key)
  }

  // Short label for where the cooldown end came from (shown next to the time in the account list).
  const cooldownSourceLabel = (source: string): string => {
    switch (String(source || "")) {
      case "hint-resetsAt":
      case "hint-message":
        return T("cooldownSource.hint")
      case "daily":
      case "daily-utc":
        return T("cooldownSource.daily")
      case "learned":
        return T("cooldownSource.learned")
      case "estimate":
        return T("cooldownSource.estimate")
      default:
        return ""
    }
  }

  const accountLines = (accounts: any[]): string[] =>
    accounts.map((a) => {
      const src = a.cooling ? cooldownSourceLabel(a.cooldownSource) : ""
      const srcSuffix = src ? ` · ${src}` : ""
      if (a.active) {
        const tail = a.cooling
          ? ` · ${T("accounts.lineCoolingShort", { minutes: N(Number(a.cooldownLeftMin) || 0) })}${srcSuffix}`
          : ""
        return `▶ ${a.label} — ${T("accounts.lineActive")}${tail}`
      }
      if (a.cooling) {
        return `⏳ ${a.label} — ${T("accounts.lineCooling", {
          time: D(Number(a.cooldownUntil) || Date.now(), "time"),
          minutes: N(Number(a.cooldownLeftMin) || 0),
        })}${srcSuffix}`
      }
      return `• ${a.label} — ${T("accounts.lineReady")}`
    })

  const showAccounts = async () => {
    if (!state.loaded) await refreshStatus(false)
    const accounts: any[] = state.accounts ?? []
    const lines = accountLines(accounts)
    const activeSuffix = state.active ? T("accounts.toastActiveSuffix", { account: state.active }) : ""
    Toast.Show({
      title: T("accounts.toastTitle", { n: N(accounts.length), active: activeSuffix }),
      description: lines.length ? lines.join("\n") : T("accounts.none"),
      persistent: true,
    })
  }

  const showUsage = async () => {
    try {
      const res = await Server.RpcAsync(RPC, "usage", {})
      const text = String(unwrap(res)?.text ?? "")
      if (!text) {
        errorToast(T("usage.title"), T("usage.empty"))
        return
      }
      Toast.Show({ title: T("usage.title"), description: text, persistent: true })
    } catch (e) {
      errorToast(T("usage.title"), String(e))
    }
  }

  const openRemoveDialog = (account: any) => {
    state.removeTarget = account
    refreshUi()
    try {
      Dialog.Open("remove-account")
    } catch (e) {
      errorToast(T("remove.title"), e)
    }
  }

  const removeAccount = async (account: any) => {
    const id = String(account?.id ?? "")
    if (!id || state.removing) return
    state.removing = id
    refreshUi()
    try {
      const res = await Server.RpcAsync(RPC, "removeAccount", { credentialID: id })
      if (!res.ok) {
        errorToast(T("remove.failed"), res.error)
        return
      }
      const data = unwrap(res)
      if (data?.ok === false) {
        errorToast(T("remove.failed"), data?.error)
        return
      }
      state.removeTarget = null
      try {
        Dialog.Close()
      } catch {}
      await refreshStatus(false)
      Toast.Info(T("remove.doneTitle"), T("remove.doneDesc", { account: account.label || id }))
    } catch (e) {
      errorToast(T("remove.failed"), e)
    } finally {
      state.removing = ""
      refreshUi()
    }
  }

  const runReset = async (sessionID: string) => {
    if (!sessionID) {
      errorToast(T("toast.noChatTitle"), T("toast.noChatDesc"))
      return
    }
    if (state.busy) {
      Toast.Info(T("toast.busyTitle"), T("toast.busyDesc"))
      return
    }
    state.busy = true
    refreshUi()
    try {
      const res = await Server.RpcAsync(RPC, "reset", { sessionID, text: "" }, { timeout: 150 })
      if (!res.ok) {
        errorToast(T("toast.resetFailed"), res.error)
        return
      }
      const data = unwrap(res)
      if (data?.ok === false) {
        if (String(data?.error ?? "") === "all-cooling") {
          // The server published an all-cooling notice; refresh to open the dialog.
          void refreshStatus(false)
          return
        }
        errorToast(T("toast.resetFailed"), data?.error)
        return
      }
      if (data?.sessionID) {
        if (data.sameChat) announceSameChat(String(data.sessionID), String(data?.account ?? ""))
        else announceContinuation(String(data.sessionID), String(data?.account ?? ""))
      }
      void refreshStatus(false)
    } catch (e) {
      errorToast(T("toast.resetFailed"), e)
    } finally {
      state.busy = false
      refreshUi()
    }
  }

  const runRotate = async () => {
    if (state.rotating) {
      Toast.Info(T("toast.busyTitle"), T("toast.busyDesc"))
      return
    }
    const routed = Sessions.Routed()
    state.rotating = true
    refreshUi()
    try {
      const res = await Server.RpcAsync(RPC, "rotate", routed?.id ? { sessionID: routed.id } : {}, { timeout: 60 })
      if (!res.ok) {
        errorToast(T("toast.rotateFailed"), res.error)
        return
      }
      const data = unwrap(res)
      if (data?.ok === false) {
        errorToast(T("toast.rotateFailed"), data?.error)
        return
      }
      Toast.Success(
        T("toast.rotatedTitle"),
        data?.account ? T("toast.rotatedDesc", { account: data.account }) : T("toast.accountSwitched"),
      )
      void refreshStatus(false)
    } catch (e) {
      errorToast(T("toast.rotateFailed"), e)
    } finally {
      state.rotating = false
      refreshUi()
    }
  }

  const fetchBrief = async (): Promise<any | null> => {
    const sid = String(Sessions.Routed()?.id ?? "")
    try {
      const r = await Server.RpcAsync(RPC, "brief", sid ? { sessionID: sid } : {})
      if (!r.ok) {
        errorToast(T("toast.briefFailed"), r.error)
        return null
      }
      const d = unwrap(r)
      if (!d?.exists) {
        Toast.Info(T("toast.briefMissingTitle"), T("toast.briefMissingDesc"))
        return null
      }
      return d
    } catch (e) {
      errorToast(T("toast.briefFailed"), e)
      return null
    }
  }

  const showBrief = async () => {
    const d = await fetchBrief()
    if (!d) return
    state.briefText = String(d.text ?? "")
    refreshUi()
    try {
      Dialog.Open("brief")
    } catch (e) {
      console.error("opencode-free-limit: Dialog.Open failed", e)
      try {
        Toast.Show({
          title: T("brief.title"),
          description: state.briefText.slice(0, 1800),
          persistent: true,
          actions: [{ label: T("common.copy"), run: () => void copyBrief(), variant: "primary" }],
        })
      } catch {}
    }
  }

  const copyBrief = async () => {
    const d = await fetchBrief()
    if (!d) return
    const text = String(d.text ?? "")
    try {
      System.CopyText(text)
    } catch (e) {
      errorToast(T("toast.briefFailed"), e)
      return
    }
    Toast.Success(
      T("toast.briefCopiedTitle"),
      T("toast.briefCopiedDesc", { chars: N(Number(d.chars) || text.length), tokens: N(Number(d.tokensEst) || 0) }),
    )
  }

  const addAccountFlow = async () => {
    if (state.adding) {
      Toast.Info(T("toast.loginAlreadyTitle"), T("toast.loginAlreadyDesc"))
      return
    }
    state.adding = true
    refreshUi()
    try {
      const started = await Server.RpcAsync(RPC, "addAccount", {})
      if (!started.ok) {
        errorToast(T("toast.loginStartFailed"), started.error)
        return
      }
      const data = unwrap(started)
      const attemptID = String(data?.attemptID ?? "")
      const url = String(data?.url ?? "")
      const instructions = String(data?.instructions ?? "")
      if (!attemptID) {
        errorToast(T("toast.loginStartFailed"), "empty attemptID")
        return
      }

      try {
        System.CopyText(instructions || url)
      } catch {}
      try {
        if (url) System.OpenExternal(url)
      } catch {}

      const waiting = Toast.Show({
        title: T("toast.loginWaitingTitle"),
        description: `${instructions ? instructions + ". " : ""}${T("toast.loginWaitingDesc")}`,
        persistent: true,
      })

      let result: any = { status: "pending" }
      for (let i = 0; i < 2; i++) {
        const r = await Server.RpcAsync(
          RPC,
          "waitAccount",
          { attemptID, timeoutMs: 270000 },
          { timeout: 290 },
        )
        if (!r.ok) {
          waiting.Dismiss()
          errorToast(T("toast.loginWaitFailed"), r.error)
          return
        }
        result = unwrap(r)
        if (result?.status === "complete" || result?.status === "failed") break
      }

      if (result?.status === "complete") {
        waiting.Dismiss()
        if (result?.duplicate) {
          Toast.Info(
            T("toast.accountDuplicateTitle"),
            result.label
              ? T("toast.accountDuplicateDesc", { account: result.label })
              : T("toast.accountDuplicateDescGeneric"),
          )
        } else {
          Toast.Success(
            T("toast.accountAdded"),
            result.label ? T("toast.accountAddedActive", { account: result.label }) : T("toast.done"),
          )
        }
      } else if (result?.status === "failed") {
        waiting.Dismiss()
        errorToast(T("toast.loginFailed"), result.message ?? T("toast.loginTryAgain"))
      } else {
        waiting.Update({
          title: T("toast.loginIncompleteTitle"),
          description: T("toast.loginIncompleteDesc"),
          variant: "error",
          persistent: true,
        })
      }
    } catch (e) {
      errorToast(T("toast.addFailed"), e)
    } finally {
      state.adding = false
      void refreshStatus(false)
      refreshUi()
    }
  }

  // ---- notice dialog (all accounts cooling / could not continue automatically) ----
  const noticeBodyText = (): string => {
    const n = state.notice
    if (!n) return ""
    const time = n.nearestUntil ? D(Number(n.nearestUntil) || 0, "time") : T("notice.unknownTime")
    const account = n.nearestLabel || T("common.unknown")
    if (n.kind === "all-cooling") {
      return T("notice.allCoolingDesc", {
        cooling: N(Number(n.cooling) || 0),
        total: N(Number(n.total) || 0),
        time,
        account,
      })
    }
    return T("notice.retryDesc", {
      ready: N(Number(n.ready) || 0),
      total: N(Number(n.total) || 0),
      cooling: N(Number(n.cooling) || 0),
      time,
      account,
    })
  }
  const noticeTitleText = (): string =>
    state.notice?.kind === "all-cooling" ? T("notice.allCoolingTitle") : T("notice.retryTitle")
  const noticeAddAccount = () => {
    try {
      Dialog.Close()
    } catch {}
    void addAccountFlow()
  }
  const noticeRetry = () => {
    const sid = String(state.notice?.sessionID || Sessions.Routed()?.id || "")
    try {
      Dialog.Close()
    } catch {}
    if (sid) void runReset(sid)
  }
  const noticeClose = () => {
    try {
      Dialog.Close()
    } catch {}
  }
  const showNotice = (n: any) => {
    state.notice = n
    refreshUi()
    // Acknowledge on the server so the same notice is not shown again after a reload.
    void (async () => {
      try {
        await Server.RpcAsync(RPC, "ackNotice", {})
      } catch {}
    })()
    try {
      Dialog.Open("notice")
    } catch (e) {
      // Fallback when the modal dialog cannot be opened: persistent toast with the same actions.
      try {
        const actions: any[] = [
          { label: T("notice.addAccount"), run: () => noticeAddAccount(), variant: n.kind === "all-cooling" ? "primary" : "secondary" },
        ]
        if (n.kind !== "all-cooling") {
          actions.push({ label: T("notice.retry"), run: () => noticeRetry(), variant: "primary" })
        }
        actions.push({ label: T("common.close"), run: () => {}, variant: "secondary" })
        Toast.Show({
          title: n.kind === "all-cooling" ? T("notice.allCoolingTitle") : T("notice.retryTitle"),
          description: noticeBodyText(),
          persistent: true,
          actions,
        })
      } catch {}
    }
  }
  const handleNotice = (n: any) => {
    const id = String(n?.id ?? "")
    if (!id || id === lastNoticeID) return
    lastNoticeID = id
    showNotice(n)
  }

  const disablePluginCompletely = async () => {
    try {
      const r = await Server.RpcAsync(RPC, "disable", {})
      if (!r.ok) {
        errorToast(T("toast.disableFailed"), r.error)
        return
      }
      const data = unwrap(r)
      if (data?.ok === false) {
        errorToast(T("toast.disableFailed"), data?.error)
        return
      }
      state.confirmDisable = false
      refreshUi()
      Toast.Show({
        title: T("toast.disablingTitle"),
        description: T("toast.disablingDesc"),
        persistent: true,
      })
    } catch (e) {
      errorToast(T("toast.disableFailed"), e)
    }
  }

  // refresh when routing another session
  try {
    Sessions.RoutedChanged.Connect(() => {
      void refreshStatus(false)
      void refreshContext()
    })
  } catch {}

  // refresh everything when the interface language changes
  try {
    I18n.Changed.Connect(() => refreshUi())
  } catch {}

  // ---- modal dialog: the handoff brief ----
  try {
    ctx.AddDialog({
      id: "brief",
      title: T("brief.title"),
      size: "large",
      render: (view: any) =>
        view.Memo("brief", changed.Version(), () =>
          ui.col({ gap: 12 }, [
            ui.code({ content: state.briefText || "", language: "markdown", wrap: true, maxLines: 30 }),
            ui.row({ gap: 8, wrap: true }, [
              ui.button({
                text: T("common.copy"),
                variant: "primary",
                onPress: () => {
                  void copyBrief()
                },
              }),
              ui.button({
                text: T("common.close"),
                variant: "ghost",
                onPress: () => {
                  try {
                    Dialog.Close()
                  } catch {}
                },
              }),
            ]),
          ]),
        ),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddDialog failed", e)
  }

  // ---- modal dialog: all accounts cooling / could not continue automatically ----
  try {
    ctx.AddDialog({
      id: "notice",
      title: T("notice.dialogTitle"),
      size: "normal",
      render: (view: any) =>
        view.Memo("notice", changed.Version(), () => {
          const n = state.notice
          if (!n) return null
          const isAllCooling = n.kind === "all-cooling"
          return ui.col({ gap: 12 }, [
            ui.text(noticeTitleText(), { size: 16 }),
            ui.text(noticeBodyText(), { color: "text-weak", size: 12 }),
            ui.row({ gap: 8, wrap: true }, [
              ui.button({
                text: T("notice.addAccount"),
                variant: isAllCooling ? "primary" : "neutral",
                onPress: () => noticeAddAccount(),
              }),
              ...(isAllCooling
                ? []
                : [
                    ui.button({
                      text: T("notice.retry"),
                      variant: "primary",
                      onPress: () => noticeRetry(),
                    }),
                  ]),
              ui.button({
                text: T("common.close"),
                variant: "ghost",
                onPress: () => noticeClose(),
              }),
            ]),
          ])
        }),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddDialog(notice) failed", e)
  }

  // ---- modal dialog: remove an account (credential only, the OpenCode account stays) ----
  try {
    ctx.AddDialog({
      id: "remove-account",
      title: T("remove.title"),
      size: "normal",
      render: (view: any) =>
        view.Memo("remove-account", changed.Version(), () => {
          const a = state.removeTarget
          if (!a) return null
          return ui.col({ gap: 12 }, [
            ui.text(T("remove.body", { account: a.label || a.id }), { size: 13 }),
            ui.row({ gap: 8, wrap: true }, [
              ui.button({
                key: "remove-account-confirm",
                text: state.removing ? T("remove.removing") : T("remove.confirm"),
                variant: "primary",
                disabled: !!state.removing,
                onPress: () => {
                  void removeAccount(a)
                },
              }),
              ui.button({
                key: "remove-account-cancel",
                text: T("common.cancel"),
                variant: "ghost",
                disabled: !!state.removing,
                onPress: () => {
                  state.removeTarget = null
                  try {
                    Dialog.Close()
                  } catch {}
                  refreshUi()
                },
              }),
            ]),
          ])
        }),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddDialog(remove-account) failed", e)
  }

  // ---- composer pill (context indicator + actions) ----
  try {
    pill = ctx.AddComposerPill({
      id: "free-limit",
      order: 10,
      show: (props?: any) => {
        const sid = String(props?.sessionId ?? "") || String(Sessions.Routed()?.id ?? "")
        if (sid && sid !== state.ctxSession && sid !== ctxPending) {
          ctxPending = sid
          void refreshContext(sid).finally(() => {
            if (ctxPending === sid) ctxPending = ""
          })
        }
        const hasCtx = !!sid && state.ctxSession === sid && state.ctxTokens > 0
        const pct = hasCtx && state.ctxLimit > 0 ? state.ctxPercent : 0
        const label = state.busy
          ? T("pill.resetting")
          : pct > 0
            ? T("pill.labelWithContext", { percent: N(pct) })
            : T("pill.label")
        const rows: any[] = [
          {
            id: "reset",
            label: state.busy ? T("settings.resetting") : T("pill.reset"),
            detail: state.singleChat ? T("pill.resetSameDetail") : T("pill.resetNewDetail"),
            run: () => {
              const s = Sessions.Routed()
              if (!s) {
                errorToast(T("toast.noChatTitle"), T("toast.noChatDesc"))
                return
              }
              void runReset(s.id)
            },
          },
          {
            id: "rotate",
            label: state.rotating ? T("pill.rotating") : T("pill.rotate"),
            detail: T("pill.rotateDetail"),
            run: () => {
              void runRotate()
            },
          },
        ]
        if (hasCtx) {
          rows.push({
            id: "context",
            label: T("pill.contextLine", {
              tokens: N(state.ctxTokens),
              limit: state.ctxLimit > 0 ? N(state.ctxLimit) : "?",
              percent: N(pct),
            }),
          })
        }
        // Brief actions belong to the fallback new-chat flow; in the default single-chat mode they
        // are hidden so the menu stays focused on continuing in this chat.
        if (state.singleChat === false) {
          const briefLine = state.briefExists
            ? T("pill.briefDetail", { chars: N(state.briefChars), tokens: N(state.briefTokens) })
            : undefined
          rows.push({
            id: "brief-show",
            label: T("pill.showBrief"),
            detail: briefLine,
            run: () => {
              void showBrief()
            },
          })
          rows.push({
            id: "brief-copy",
            label: T("pill.copyBrief"),
            detail: briefLine,
            run: () => {
              void copyBrief()
            },
          })
        }
        rows.push(
          {
            id: "accounts",
            label: T("pill.accounts", { n: state.accountCount || "…" }),
            detail: state.active || undefined,
            run: () => {
              void showAccounts()
            },
          },
          {
            id: "add",
            label: state.adding ? T("pill.adding") : T("pill.add"),
            run: () => {
              void addAccountFlow()
            },
          },
          {
            id: "auto",
            label: auto.Get() ? T("pill.autoOn") : T("pill.autoOff"),
            detail: auto.Get() ? T("pill.autoOnDetail") : T("pill.autoOffDetail"),
            run: () => {
              void toggleAutoReset()
            },
          },
          {
            id: "settings",
            label: T("pill.settings"),
            run: () => {
              Layout.OpenSettings("opencode-free-limit")
            },
          },
        )
        return {
          label,
          title: T("pill.title", { account: state.active || T("common.unknown") }),
          rows,
        }
      },
    })
  } catch (e) {
    console.error("opencode-free-limit: AddComposerPill failed", e)
  }

  // ---- Settings page ----
  try {
    ctx.AddSettingsPage({
      id: "opencode-free-limit",
      title: T("settings.title"),
      description: T("settings.description"),
      render: (view: any) =>
        view.Memo("page", changed.Version(), () => {
          const accounts: any[] = state.accounts ?? []
          const accountRows = [
            ...(accounts.length
              ? accounts.map((a) => {
                  const cooling = !!a.cooling
                  let desc = T("accounts.readyDesc")
                  let badge = T("accounts.badgeReady")
                  if (a.active) {
                    desc = T("accounts.activeDesc")
                    badge = T("accounts.badgeActive")
                  }
                  if (cooling) {
                    const left = N(Number(a.cooldownLeftMin) || 0)
                    const when = D(Number(a.cooldownUntil) || Date.now(), "time")
                    desc = T("accounts.coolingDesc", { time: when, minutes: left })
                    const srcLabel = cooldownSourceLabel(a.cooldownSource)
                    if (srcLabel) desc += ` · ${srcLabel}`
                    if (a.active) badge = T("accounts.badgeCooling")
                    else badge = `⏳ ${D(Number(a.cooldownUntil) || Date.now(), "time")}`
                  }
                  return ui.settingsRow(
                    { id: "acc-" + a.id, title: a.label || a.id, description: desc },
                    ui.row({ gap: 6, align: "center", wrap: true }, [
                      ui.text(badge, { color: "text-weak", noWrap: true }),
                      ui.button({
                        key: "acc-remove-" + a.id,
                        text: state.removing === a.id ? T("remove.removing") : T("settings.removeButton"),
                        variant: "ghost",
                        size: "small",
                        disabled: !!state.removing,
                        onPress: () => openRemoveDialog(a),
                      }),
                    ]),
                  )
                })
              : [
                  ui.settingsRow({
                    id: "acc-none",
                    title: state.loaded ? T("accounts.none") : "…",
                    description: T("settings.refresh"),
                  }),
                ]),
            ui.settingsRow(
              { id: "acc-add", title: T("settings.addButton"), description: T("settings.addAccountDesc") },
              ui.button({
                key: "acc-add-button",
                text: state.adding ? T("settings.adding") : T("settings.addButton"),
                variant: "neutral",
                size: "small",
                disabled: state.adding,
                onPress: () => {
                  void addAccountFlow()
                },
              }),
            ),
          ]

          const briefDesc = state.briefExists
            ? T("settings.briefInfoDesc", {
                chars: N(state.briefChars),
                tokens: N(state.briefTokens),
                when: state.briefSavedAt ? D(state.briefSavedAt, "monthDayTime") : "",
              })
            : T("settings.briefInfoEmpty")

          const budgetOptions = [
            { v: 12000, tokens: "3.8k" },
            { v: 24000, tokens: "7.5k" },
            { v: 48000, tokens: "15k" },
            { v: 110000, tokens: "34k" },
          ].map((o) => ({
            value: String(o.v),
            label: T("settings.budgetOption", { chars: N(o.v), tokens: o.tokens }),
          }))

          const readyAccounts = accounts.filter((a) => !a.cooling)
          const coolingAccounts = accounts.filter((a) => a.cooling)
          const nearestCooling = coolingAccounts
            .slice()
            .sort(
              (a, b) =>
                (Number(a.cooldownUntil) || Number.MAX_SAFE_INTEGER) -
                (Number(b.cooldownUntil) || Number.MAX_SAFE_INTEGER),
            )[0]
          const accountsSummary =
            accounts.length === 0
              ? ""
              : coolingAccounts.length === 0
                ? T("settings.summaryAllReady", {
                    ready: N(readyAccounts.length),
                    total: N(accounts.length),
                  })
                : T("settings.summaryCooling", {
                    ready: N(readyAccounts.length),
                    total: N(accounts.length),
                    cooling: N(coolingAccounts.length),
                    time: D(Number(nearestCooling.cooldownUntil) || Date.now(), "time"),
                    account: nearestCooling.label || nearestCooling.id || T("common.unknown"),
                  })

          return ui.col({ gap: 16 }, [
            ui.settingsList({ title: T("settings.statusSection") }, [
              ui.settingsRow(
                {
                  id: "active-account",
                  title: T("settings.activeAccount"),
                  description: state.active || T("settings.unknown"),
                },
                ui.text(T("settings.accountCount", { n: N(state.accountCount || 0) }), {
                  color: "text-weak",
                  noWrap: true,
                }),
              ),
              ui.settingsRow(
                {
                  id: "auto-reset",
                  title: T("settings.autoReset"),
                  description: state.singleChat ? T("settings.autoResetDescSame") : T("settings.autoResetDescNew"),
                },
                ui.checkbox({
                  text: T("common.enabled"),
                  checked: auto.Get(),
                  onChange: (e: any) => {
                    void applyAutoReset(!!e.checked)
                  },
                }),
              ),
            ]),
            ...(accountsSummary ? [ui.text(accountsSummary, { color: "text-weak", size: 12 })] : []),
            ui.row({ gap: 8, wrap: true }, [
              ui.button({
                text: state.busy ? T("settings.resetting") : T("settings.resetButton"),
                variant: "primary",
                disabled: state.busy,
                onPress: () => {
                  const s = Sessions.Routed()
                  if (!s) {
                    errorToast(T("toast.noChatTitle"), T("toast.noChatDesc"))
                    return
                  }
                  void runReset(s.id)
                },
              }),
              ui.button({
                text: state.rotating ? T("settings.rotating") : T("settings.rotateButton"),
                variant: "neutral",
                disabled: state.rotating,
                onPress: () => {
                  void runRotate()
                },
              }),
              ui.button({
                text: state.adding ? T("settings.adding") : T("settings.addButton"),
                variant: "neutral",
                disabled: state.adding,
                onPress: () => {
                  void addAccountFlow()
                },
              }),
              ui.button({
                text: T("settings.refresh"),
                variant: "ghost",
                onPress: () => {
                  void refreshStatus(true)
                },
              }),
            ]),
            ui.settingsList({ title: T("settings.interfaceSection") }, [
              ui.settingsRow(
                {
                  id: "language",
                  title: T("settings.languageTitle"),
                  description: T("settings.languageDesc"),
                },
                ui.select({
                  key: "settings-language",
                  value: String(state.language || "auto"),
                  options: [
                    { value: "auto", label: T("language.auto") },
                    ...LOCALES.map((l: any) => ({ value: l.id, label: l.label })),
                  ],
                  onChange: (e: any) => {
                    const v = String(e?.value ?? "auto")
                    if (v !== "auto" && !LOCALES.some((l: any) => l.id === v)) return
                    const label =
                      v === "auto" ? T("language.auto") : (LOCALES.find((l: any) => l.id === v)?.label ?? v)
                    void applySettingsPatch({ language: v }, T("toast.languageSaved"), label)
                  },
                }),
              ),
            ]),
            ui.settingsList({ title: T("settings.accountsSection", { n: N(accounts.length) }) }, accountRows),
            ui.settingsList({ title: T("settings.continueSection") }, [
              ui.settingsRow(
                {
                  id: "single-chat",
                  title: T("settings.singleChatTitle"),
                  description: T("settings.singleChatDesc"),
                },
                ui.checkbox({
                  text: T("common.enabled"),
                  checked: state.singleChat !== false,
                  onChange: (e: any) => {
                    const on = !!e.checked
                    void applySettingsPatch(
                      { singleChat: on },
                      on ? T("toast.singleChatOn") : T("toast.singleChatOff"),
                    )
                  },
                }),
              ),
              ui.settingsRow(
                {
                  id: "cooldown-mode",
                  title: T("settings.cooldownModeTitle"),
                  description: T("settings.cooldownModeDesc"),
                },
                ui.select({
                  key: "settings-cooldown-mode",
                  value: String(state.cooldownMode || "smart"),
                  options: COOLDOWN_MODE_OPTIONS.map((m) => ({ value: m, label: cooldownModeLabel(m) })),
                  onChange: (e: any) => {
                    const v = String(e?.value ?? "")
                    if (!COOLDOWN_MODE_OPTIONS.includes(v as any)) return
                    void applySettingsPatch(
                      { cooldownMode: v },
                      T("toast.cooldownSaved"),
                      cooldownModeLabel(v),
                    )
                  },
                }),
              ),
              ui.settingsRow(
                {
                  id: "cooldown-minutes",
                  title: T("settings.cooldownTitle"),
                  description: T("settings.cooldownDesc"),
                },
                ui.select({
                  key: "settings-cooldown-minutes",
                  value: String(state.cooldownMinutes ?? 480),
                  options: COOLDOWN_OPTIONS.map((v) => ({ value: String(v), label: cooldownLabel(v) })),
                  onChange: (e: any) => {
                    const v = Number(e?.value ?? NaN)
                    if (!Number.isFinite(v)) return
                    void applySettingsPatch({ cooldownMinutes: v }, T("toast.cooldownSaved"), cooldownLabel(v))
                  },
                }),
              ),
              ui.settingsRow(
                {
                  id: "notify-reset",
                  title: T("settings.notifyTitle"),
                  description: T("settings.notifyDesc"),
                },
                ui.checkbox({
                  text: T("common.enabled"),
                  checked: state.notifyOnReset !== false,
                  onChange: (e: any) => {
                    const on = !!e.checked
                    void applySettingsPatch(
                      { notifyOnReset: on },
                      on ? T("toast.notifyOnTitle") : T("toast.notifyOffTitle"),
                    )
                  },
                }),
              ),
            ]),
            ui.text(T("settings.cooldownModeHelp"), { color: "text-weak", size: 12 }),
            ...(state.singleChat === false
              ? [
                  ui.settingsList({ title: T("settings.handoffSection") }, [
                    ui.settingsRow(
                      {
                        id: "handoff-budget",
                        title: T("settings.handoffBudgetTitle"),
                        description: T("settings.handoffBudgetDesc"),
                      },
                      ui.select({
                        key: "settings-handoff-budget",
                        value: String(state.handoffBudgetChars || 24000),
                        options: budgetOptions,
                        onChange: (e: any) => {
                          const v = Number(e?.value ?? 0)
                          if (!v) return
                          void applySettingsPatch(
                            { handoffBudgetChars: v },
                            T("toast.budgetSaved"),
                            T("settings.budgetOption", { chars: N(v), tokens: `${(v / 3.2 / 1000).toFixed(1)}k` }),
                          )
                        },
                      }),
                    ),
                    ui.settingsRow(
                      {
                        id: "handoff-git",
                        title: T("settings.handoffGitTitle"),
                        description: T("settings.handoffGitDesc"),
                      },
                      ui.checkbox({
                        text: T("common.enabled"),
                        checked: state.includeGitStatus !== false,
                        onChange: (e: any) => {
                          void applySettingsPatch(
                            { includeGitStatus: !!e.checked },
                            e?.checked ? T("settings.gitOn") : T("settings.gitOff"),
                          )
                        },
                      }),
                    ),
                  ]),
                  ui.settingsList({ title: T("settings.briefSection") }, [
                    ui.settingsRow(
                      { id: "brief-info", title: T("settings.briefInfoTitle"), description: briefDesc },
                      ui.row({ gap: 8, wrap: true }, [
                        ui.button({
                          text: T("pill.showBrief"),
                          variant: "neutral",
                          size: "small",
                          onPress: () => {
                            void showBrief()
                          },
                        }),
                        ui.button({
                          text: T("pill.copyBrief"),
                          variant: "ghost",
                          size: "small",
                          onPress: () => {
                            void copyBrief()
                          },
                        }),
                      ]),
                    ),
                  ]),
                ]
              : [ui.text(T("settings.handoffHiddenHint"), { color: "text-weak", size: 12 })]),
            ui.text(T("settings.help"), { color: "text-weak", size: 12 }),
            ui.text(T("settings.disableHint"), { color: "text-weak", size: 12 }),
            state.confirmDisable
              ? ui.col({ gap: 8 }, [
                  ui.text(T("settings.confirmDisableText"), { size: 12 }),
                  ui.row({ gap: 8, wrap: true }, [
                    ui.button({
                      text: T("settings.confirmDisableButton"),
                      variant: "danger",
                      onPress: () => {
                        void disablePluginCompletely()
                      },
                    }),
                    ui.button({
                      text: T("settings.cancel"),
                      variant: "ghost",
                      onPress: () => {
                        state.confirmDisable = false
                        refreshUi()
                      },
                    }),
                  ]),
                ])
              : ui.row({ gap: 8, wrap: true }, [
                  ui.button({
                    text: T("settings.disableButton"),
                    variant: "danger",
                    onPress: () => {
                      state.confirmDisable = true
                      refreshUi()
                    },
                  }),
                ]),
          ])
        }),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddSettingsPage failed", e)
  }

  // ---- slash commands ----
  ctx.AddCommand({
    id: "accounts",
    title: T("cmd.accounts.title"),
    description: T("cmd.accounts.desc"),
    slash: { name: "accounts" },
    run: async () => {
      await showAccounts()
    },
  })

  ctx.AddCommand({
    id: "usage",
    title: T("cmd.usage.title"),
    description: T("cmd.usage.desc"),
    slash: { name: "usage" },
    run: async () => {
      await showUsage()
    },
  })

  ctx.AddCommand({
    id: "add-account",
    title: T("cmd.addAccount.title"),
    description: T("cmd.addAccount.desc"),
    slash: { name: "add-account" },
    run: async () => {
      await addAccountFlow()
    },
  })

  ctx.AddCommand({
    id: "auto-reset",
    title: T("cmd.autoReset.title"),
    description: T("cmd.autoReset.desc"),
    slash: { name: "auto-reset", arguments: true },
    run: async (input?: string) => {
      const arg = String(input ?? "").trim().toLowerCase()
      let enabled = auto.Get()
      if (arg === "on" || arg === "вкл" || arg === "1" || arg === "true") enabled = true
      else if (arg === "off" || arg === "выкл" || arg === "0" || arg === "false") enabled = false
      else enabled = !enabled
      if (await applyAutoReset(enabled))
        Toast.Info(
          enabled ? T("toast.autoOnTitle") : T("toast.autoOffTitle"),
          enabled ? (state.singleChat ? T("toast.autoOnDescSame") : T("toast.autoOnDescNew")) : T("toast.autoOffDesc"),
        )
    },
  })

  ctx.AddCommand({
    id: "rotate-account",
    title: T("cmd.rotate.title"),
    description: T("cmd.rotate.desc"),
    slash: { name: "rotate-account" },
    run: async () => {
      await runRotate()
    },
  })

  // ---- palette commands ----
  ctx.AddCommand({
    id: "reset",
    title: T("cmd.reset.title"),
    description: T("cmd.reset.desc"),
    bind: "mod+alt+r",
    requiresSession: true,
    run: async () => {
      const routed = Sessions.Routed()
      if (!routed) return errorToast(T("toast.noChatTitle"), T("toast.noChatDesc"))
      await runReset(routed.id)
    },
  })

  ctx.AddCommand({
    id: "disable",
    title: T("cmd.disable.title"),
    description: T("cmd.disable.desc"),
    run: async () => {
      await disablePluginCompletely()
    },
  })

  ctx.AddCommand({
    id: "settings",
    title: T("cmd.settings.title"),
    description: T("cmd.settings.desc"),
    bind: "mod+alt+a",
    run: () => {
      void refreshStatus(false)
      Layout.OpenSettings("opencode-free-limit")
    },
  })

  void refreshStatus(false)
})
