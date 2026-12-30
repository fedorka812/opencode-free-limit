import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// OpenCode Free Unlimited — GUI half (server half is index.ts in the same folder).
//
// UI:
// - Composer pill "OpenCode Free": reset & continue, accounts, add account, auto-reset toggle.
// - Settings page "OpenCode Free": active account, account list, buttons, auto-reset.
// - Settings > Plugins checkbox for auto-reset.
// - Slash commands: /reset-limit (server), /accounts, /add-account, /auto-reset on|off.
// - Palette: "OpenCode: сбросить лимит и продолжить" (mod+alt+r), "настройки" (mod+alt+a).
// - Auto-opens continuation chats (title ends with "— продолжение HH:MM · account") + toast.

const RPC = "opencode-free-limit"
const CONTINUATION_RE = / — продолжение \d{2}:\d{2}(?: · (.+))?$/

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

  const auto = Store.Value("auto-reset", true)
  const changed = ctx.CreateSignal()

  const state: any = {
    loaded: false,
    active: "",
    accountCount: 0,
    accounts: [] as any[],
    busy: false,
    adding: false,
    confirmDisable: false,
    handoffBudgetChars: 24000,
    includeGitStatus: true,
    maxAutoResetChain: 0,
  }
  const announced = new Set<string>()
  let pill: any = null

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
      "Лимит сброшен — продолжаем в новом чате",
      account ? `Аккаунт: ${account}` : "Аккаунт переключён",
    )
    try {
      Notifications.Notify({
        title: "Лимит сброшен",
        body: account ? `Продолжаем с аккаунтом ${account}` : "Продолжаем в новом чате",
        sessionId: id,
      })
    } catch {}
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
      }
      if (stRes.ok) {
        const st = unwrap(stRes)
        state.active = String(st?.active ?? state.active)
        state.accountCount = Number(st?.accountCount ?? state.accountCount)
        if (typeof st?.autoReset === "boolean") {
          state.autoReset = st.autoReset
          if (auto.Get() !== st.autoReset) auto.Set(st.autoReset)
        }
      }
      if (acRes.ok) {
        const ac = unwrap(acRes)
        state.accounts = Array.isArray(ac?.accounts) ? ac.accounts : []
        state.active = String(ac?.active ?? state.active)
        state.accountCount = state.accounts.length
      }
      state.loaded = !!(stRes.ok || acRes.ok)
      refreshUi()
      if (notify && state.loaded)
        Toast.Info("Список аккаунтов обновлён", state.active ? `Активен: ${state.active}` : "")
      if (notify && !state.loaded) errorToast("Не удалось обновить список", stRes.error ?? acRes.error ?? "")
    } catch (e) {
      if (notify) errorToast("Не удалось обновить список", e)
    }
  }

  const applyAutoReset = async (enabled: boolean) => {
    auto.Set(enabled)
    state.autoReset = enabled
    refreshUi()
    const r = await Server.RpcAsync(RPC, "setAutoReset", { enabled })
    if (!r.ok) errorToast("Не удалось сохранить настройку", r.error)
    return r.ok
  }

  const applyHandoffSettings = async (patch: Record<string, any>, okTitle: string, okDetail?: string) => {
    try {
      const r = await Server.RpcAsync(RPC, "setSettings", patch)
      if (!r.ok) {
        errorToast("Не удалось сохранить настройку", r.error)
        return false
      }
      const s = unwrap(r)
      if (typeof s?.handoffBudgetChars === "number") state.handoffBudgetChars = s.handoffBudgetChars
      if (typeof s?.includeGitStatus === "boolean") state.includeGitStatus = s.includeGitStatus
      if (typeof s?.maxAutoResetChain === "number") state.maxAutoResetChain = s.maxAutoResetChain
      refreshUi()
      Toast.Info(okTitle, okDetail ?? "")
      return true
    } catch (e) {
      errorToast("Не удалось сохранить настройку", e)
      return false
    }
  }

  const toggleAutoReset = async () => {
    const next = !auto.Get()
    if (await applyAutoReset(next)) {
      Toast.Info(
        next ? "Авто-сброс включён" : "Авто-сброс выключен",
        next
          ? "При лимите аккаунт сменится сам, новый чат откроется автоматически"
          : "Сбрасывать лимит можно вручную через /reset-limit или кнопкой",
      )
    }
  }

  const showAccounts = async () => {
    if (!state.loaded) await refreshStatus(false)
    const accounts: any[] = state.accounts ?? []
    const lines = accounts.map((a) => `${a.active ? "▶ " : "• "}${a.label}${a.active ? " — активен" : ""}`)
    Toast.Show({
      title: `Аккаунты OpenCode: ${accounts.length}${state.active ? ` (активен ${state.active})` : ""}`,
      description: lines.length ? lines.join("\n") : "Аккаунты не найдены",
      persistent: true,
    })
  }

  const runReset = async (sessionID: string) => {
    if (!sessionID) {
      errorToast("Нет открытого чата", "откройте чат и повторите")
      return
    }
    if (state.busy) {
      Toast.Info("Сброс уже выполняется", "подождите пару секунд")
      return
    }
    state.busy = true
    refreshUi()
    try {
      const res = await Server.RpcAsync(RPC, "reset", { sessionID, text: "" }, { timeout: 150 })
      if (!res.ok) {
        errorToast("Не удалось сбросить лимит", res.error)
        return
      }
      const data = unwrap(res)
      if (data?.ok === false) {
        errorToast("Не удалось сбросить лимит", data?.error)
        return
      }
      if (data?.sessionID) announceContinuation(String(data.sessionID), String(data?.account ?? ""))
      void refreshStatus(false)
    } catch (e) {
      errorToast("Не удалось сбросить лимит", e)
    } finally {
      state.busy = false
      refreshUi()
    }
  }

  const addAccountFlow = async () => {
    if (state.adding) {
      Toast.Info("Вход уже идёт", "подтвердите вход в браузере")
      return
    }
    state.adding = true
    refreshUi()
    try {
      const started = await Server.RpcAsync(RPC, "addAccount", {})
      if (!started.ok) {
        errorToast("Не удалось начать вход", started.error)
        return
      }
      const data = unwrap(started)
      const attemptID = String(data?.attemptID ?? "")
      const url = String(data?.url ?? "")
      const instructions = String(data?.instructions ?? "")
      if (!attemptID) {
        errorToast("Не удалось начать вход", "пустой attemptID")
        return
      }

      try {
        System.CopyText(instructions || url)
      } catch {}
      try {
        if (url) System.OpenExternal(url)
      } catch {}

      const waiting = Toast.Show({
        title: "Добавление аккаунта OpenCode",
        description: `${instructions ? instructions + ". " : ""}Страница входа открыта в браузере, код скопирован в буфер обмена. Жду подтверждения…`,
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
          errorToast("Не удалось дождаться входа", r.error)
          return
        }
        result = unwrap(r)
        if (result?.status === "complete" || result?.status === "failed") break
      }

      if (result?.status === "complete") {
        waiting.Dismiss()
        Toast.Success("Аккаунт добавлен", result.label ? `Активен: ${result.label}` : "Готово")
      } else if (result?.status === "failed") {
        waiting.Dismiss()
        errorToast("Вход не удался", result.message ?? "попробуйте ещё раз")
      } else {
        waiting.Update({
          title: "Вход не завершён",
          description: "Код истёк или вход не подтвердили. Запустите добавление аккаунта ещё раз.",
          variant: "error",
          persistent: true,
        })
      }
    } catch (e) {
      errorToast("Не удалось добавить аккаунт", e)
    } finally {
      state.adding = false
      void refreshStatus(false)
      refreshUi()
    }
  }

  const disablePluginCompletely = async () => {
    try {
      const r = await Server.RpcAsync(RPC, "disable", {})
      if (!r.ok) {
        errorToast("Не удалось выключить плагин", r.error)
        return
      }
      const data = unwrap(r)
      if (data?.ok === false) {
        errorToast("Не удалось выключить плагин", data?.error)
        return
      }
      state.confirmDisable = false
      refreshUi()
      Toast.Show({
        title: "Плагин выключается…",
        description:
          "Серверная часть отключится через пару секунд. Включить обратно: запустите scripts/toggle.ps1 из папки плагина или удалите \"-opencode-free-limit\" из plugins в opencode.json.",
        persistent: true,
      })
    } catch (e) {
      errorToast("Не удалось выключить плагин", e)
    }
  }

  // refresh when routing another session
  try {
    Sessions.RoutedChanged.Connect(() => {
      void refreshStatus(false)
    })
  } catch {}

  // ---- composer pill ----
  try {
    pill = ctx.AddComposerPill({
      id: "free-limit",
      order: 10,
      show: () => ({
        label: state.busy ? "OpenCode Free…" : "OpenCode Free",
        title: `Бесплатные модели OpenCode. Аккаунт: ${state.active || "неизвестен"}`,
        rows: [
          {
            id: "reset",
            label: state.busy ? "Сброс лимита…" : "Сбросить лимит и продолжить",
            detail: state.active || undefined,
            run: () => {
              const s = Sessions.Routed()
              if (!s) {
                errorToast("Нет открытого чата", "откройте чат и повторите")
                return
              }
              void runReset(s.id)
            },
          },
          {
            id: "accounts",
            label: `Аккаунты (${state.accountCount || "…"})`,
            detail: state.active || undefined,
            run: () => {
              void showAccounts()
            },
          },
          {
            id: "add",
            label: state.adding ? "Добавление аккаунта…" : "Добавить аккаунт…",
            run: () => {
              void addAccountFlow()
            },
          },
          {
            id: "auto",
            label: `Авто-сброс: ${auto.Get() ? "вкл" : "выкл"}`,
            detail: auto.Get() ? "сам сменит аккаунт" : "только вручную",
            run: () => {
              void toggleAutoReset()
            },
          },
          {
            id: "settings",
            label: "Настройки и аккаунты…",
            run: () => {
              Layout.OpenSettings("opencode-free-limit")
            },
          },
        ],
      }),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddComposerPill failed", e)
  }

  // ---- Settings page ----
  try {
    ctx.AddSettingsPage({
      id: "opencode-free-limit",
      title: "OpenCode Free",
      description: "Бесплатные модели OpenCode: аккаунты, лимиты, автопродолжение",
      render: (view: any) =>
        view.Memo("page", changed.Version(), () => {
          const accounts: any[] = state.accounts ?? []
          const accountRows = accounts.length
            ? accounts.map((a) =>
                ui.settingsRow(
                  {
                    id: "acc-" + a.id,
                    title: a.label || a.id,
                    description: a.active ? "Активный аккаунт" : "Резервный аккаунт",
                  },
                  ui.text(a.active ? "● активен" : "○ резерв", { color: "text-weak", noWrap: true }),
                ),
              )
            : [
                ui.settingsRow({
                  id: "acc-none",
                  title: state.loaded ? "Аккаунты не найдены" : "Загрузка…",
                  description: "Нажмите «Обновить» или «Добавить аккаунт»",
                }),
              ]

          return ui.col({ gap: 16 }, [
            ui.settingsList({ title: "Статус" }, [
              ui.settingsRow(
                {
                  id: "active-account",
                  title: "Активный аккаунт OpenCode",
                  description: state.active || "неизвестен — нажмите «Обновить»",
                },
                ui.text(`${state.accountCount || 0} акк.`, { color: "text-weak", noWrap: true }),
              ),
              ui.settingsRow(
                {
                  id: "auto-reset",
                  title: "Авто-сброс лимита",
                  description:
                    "При ошибке бесплатного лимита автоматически сменить аккаунт и открыть чат-продолжение",
                },
                ui.checkbox({
                  text: "Включён",
                  checked: auto.Get(),
                  onChange: (e: any) => {
                    void applyAutoReset(!!e.checked)
                  },
                }),
              ),
            ]),
            ui.row({ gap: 8, wrap: true }, [
              ui.button({
                text: state.busy ? "Сброс…" : "Сбросить лимит и продолжить",
                variant: "primary",
                disabled: state.busy,
                onPress: () => {
                  const s = Sessions.Routed()
                  if (!s) {
                    errorToast("Нет открытого чата", "откройте чат и повторите")
                    return
                  }
                  void runReset(s.id)
                },
              }),
              ui.button({
                text: state.adding ? "Ожидание входа…" : "Добавить аккаунт",
                variant: "neutral",
                disabled: state.adding,
                onPress: () => {
                  void addAccountFlow()
                },
              }),
              ui.button({
                text: "Обновить",
                variant: "ghost",
                onPress: () => {
                  void refreshStatus(true)
                },
              }),
            ]),
            ui.settingsList({ title: `Аккаунты OpenCode (${accounts.length})` }, accountRows),
            ui.settingsList({ title: "Перенос контекста при сбросе" }, [
              ui.settingsRow(
                {
                  id: "handoff-budget",
                  title: "Размер конспекта",
                  description:
                    "Сброс переносит в новый чат компактный конспект (цель, сжатая история, последние реплики, файлы, git) вместо всей переписки — контекст не растёт от сброса к сбросу",
                },
                ui.select({
                  value: String(state.handoffBudgetChars || 24000),
                  options: [
                    { value: "12000", label: "12 000 знаков · ≈3.7k токенов" },
                    { value: "24000", label: "24 000 знаков · ≈7.5k токенов" },
                    { value: "48000", label: "48 000 знаков · ≈15k токенов" },
                    { value: "110000", label: "110 000 знаков · ≈34k токенов" },
                  ],
                  onChange: (e: any) => {
                    const v = Number(e?.value ?? 0)
                    if (!v) return
                    void applyHandoffSettings({ handoffBudgetChars: v }, "Размер конспекта сохранён", `${v.toLocaleString("ru-RU")} знаков`)
                  },
                }),
              ),
              ui.settingsRow(
                {
                  id: "handoff-git",
                  title: "Учитывать рабочую копию git",
                  description: "Добавлять в конспект git status и git diff --stat каталога чата",
                },
                ui.checkbox({
                  text: "Включён",
                  checked: state.includeGitStatus !== false,
                  onChange: (e: any) => {
                    void applyHandoffSettings({ includeGitStatus: !!e.checked }, e?.checked ? "Git-сводка включена" : "Git-сводка выключена")
                  },
                }),
              ),
            ]),
            ui.text(
              "В чате: /reset-limit — сменить аккаунт и продолжить; /accounts — список; /add-account — войти в новый аккаунт; /auto-reset on|off — авто-сброс. Кнопка «OpenCode Free» над полем ввода открывает те же действия.",
              { color: "text-weak", size: 12 },
            ),
            ui.text(
              "Переключатель в Settings → Plugins умеет отключать только интерфейс этого плагина. Полное выключение (интерфейс + сервер, команды и авто-сброс):",
              { color: "text-weak", size: 12 },
            ),
            state.confirmDisable
              ? ui.col({ gap: 8 }, [
                  ui.text(
                    "Плагин будет отключён полностью: авто-сброс, /reset-limit и все кнопки перестанут работать до включения обратно. Включить обратно можно через scripts/toggle.ps1 из папки плагина или удалив \"-opencode-free-limit\" из plugins в opencode.json.",
                    { size: 12 },
                  ),
                  ui.row({ gap: 8, wrap: true }, [
                    ui.button({
                      text: "Да, выключить полностью",
                      variant: "danger",
                      onPress: () => {
                        void disablePluginCompletely()
                      },
                    }),
                    ui.button({
                      text: "Отмена",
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
                    text: "Выключить плагин полностью…",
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

  // ---- Settings > Plugins checkbox ----
  try {
    ctx.AddSetting({
      id: "auto-reset",
      title: "Авто-сброс лимита OpenCode",
      description:
        "При ошибке бесплатного лимита автоматически сменить аккаунт и продолжить диалог в новом чате",
      render: (view: any) =>
        view.Memo("auto-reset", auto.Version(), () =>
          ui.checkbox({
            text: "Включён",
            checked: auto.Get(),
            onChange: (e: any) => {
              void applyAutoReset(!!e.checked)
            },
          }),
        ),
    })
  } catch (e) {
    console.error("opencode-free-limit: AddSetting failed", e)
  }

  // ---- slash commands ----
  ctx.AddCommand({
    id: "accounts",
    title: "OpenCode: аккаунты бесплатной модели",
    description: "Показать все добавленные аккаунты и активный",
    slash: { name: "accounts" },
    run: async () => {
      await showAccounts()
    },
  })

  ctx.AddCommand({
    id: "add-account",
    title: "OpenCode: добавить аккаунт",
    description: "Войти в новый аккаунт по коду устройства",
    slash: { name: "add-account" },
    run: async () => {
      await addAccountFlow()
    },
  })

  ctx.AddCommand({
    id: "auto-reset",
    title: "OpenCode: авто-сброс лимита",
    description: "Включить или выключить автоматическую смену аккаунта при лимите",
    slash: { name: "auto-reset", arguments: true },
    run: async (input?: string) => {
      const arg = String(input ?? "").trim().toLowerCase()
      let enabled = auto.Get()
      if (arg === "on" || arg === "вкл" || arg === "1" || arg === "true") enabled = true
      else if (arg === "off" || arg === "выкл" || arg === "0" || arg === "false") enabled = false
      else enabled = !enabled
      if (await applyAutoReset(enabled))
        Toast.Info(
          enabled ? "Авто-сброс включён" : "Авто-сброс выключен",
          enabled
            ? "При лимите аккаунт сменится сам, новый чат откроется автоматически"
            : "Сбрасывать лимит можно вручную через /reset-limit или кнопкой",
        )
    },
  })

  // ---- palette commands ----
  ctx.AddCommand({
    id: "reset",
    title: "OpenCode: сбросить лимит и продолжить",
    description: "Сменить аккаунт и открыть новый чат с перенесённой историей",
    bind: "mod+alt+r",
    requiresSession: true,
    run: async () => {
      const routed = Sessions.Routed()
      if (!routed) return errorToast("Нет открытого чата", "откройте чат и повторите")
      await runReset(routed.id)
    },
  })

  ctx.AddCommand({
    id: "disable",
    title: "OpenCode Free: выключить плагин полностью",
    description: "Отключить и интерфейс, и серверную часть (добавляет -opencode-free-limit в plugins в opencode.json)",
    run: async () => {
      await disablePluginCompletely()
    },
  })

  ctx.AddCommand({
    id: "settings",
    title: "OpenCode Free: настройки и аккаунты",
    description: "Открыть страницу настроек OpenCode Free",
    bind: "mod+alt+a",
    run: () => {
      void refreshStatus(false)
      Layout.OpenSettings("opencode-free-limit")
    },
  })

  void refreshStatus(false)
})
