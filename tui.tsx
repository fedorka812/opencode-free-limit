/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { Show, createMemo } from "solid-js"

// OpenCode Free Unlimited — TUI half (terminal UI). Server half is index.ts, GUI half is init.ts.
//
// Commands (palette + slash):
//   /rotate-account      switch to the next account without a new chat
//   /accounts            accounts, cooldowns and the active one
//   /auto-reset [on|off] toggle automatic rotation on a free limit
//   /brief               show the latest context handoff brief
//   /limit-status        active account, context usage and brief stats
// (`/reset-limit [text]` is registered by the server half and works in the TUI too.)
//
// The footer indicator shows the current chat context usage ("OC Free · 8 330 (4%)").

const RPC = "opencode-free-limit"

function prefersRussian(): boolean {
  try {
    const env = (globalThis as any)?.process?.env ?? {}
    const raw = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || "").toLowerCase()
    if (raw.startsWith("ru")) return true
    if (raw && !raw.startsWith("ru")) return false
    const loc = Intl.DateTimeFormat().resolvedOptions().locale || ""
    return loc.toLowerCase().startsWith("ru")
  } catch {
    return false
  }
}

const RU = prefersRussian()
const t = (en: string, ru: string): string => (RU ? ru : en)

function unwrap(res: any): any {
  if (res && typeof res === "object" && "output" in res) return res.output
  return res ?? {}
}

async function rpc(context: any, method: string, input: any = {}): Promise<any> {
  const client: any = context?.client
  const call = client?.rpc?.call
  if (typeof call !== "function") throw new Error(t("RPC is not available (server plugin not loaded?)", "RPC недоступен (серверный плагин не загружен?)"))
  const res = await call({ rpcID: RPC, method, input })
  return unwrap(res)
}

function currentSessionID(context: any): string {
  try {
    const route = context?.ui?.router?.current?.()
    if (route && route.type === "session" && route.sessionID) return String(route.sessionID)
  } catch {}
  return ""
}

function toast(context: any, message: string, variant: "default" | "success" | "error" = "default") {
  try {
    context.ui.toast.show({ title: "OpenCode Free", message, variant })
  } catch {}
}

function fmt(value: number): string {
  try {
    return Number(value || 0).toLocaleString("en-US")
  } catch {
    return String(value || 0)
  }
}

function accountLines(accounts: any[]): string[] {
  return accounts.map((a) => {
    if (a.active) {
      const extra = a.cooling ? ` · ${t("cooling", "остывает")}, ~${a.cooldownLeftMin} ${t("min", "мин")}` : ""
      return `▶ ${a.label} — ${t("active", "активен")}${extra}`
    }
    if (a.cooling) {
      return `⏳ ${a.label} — ${t("cooling", "остывает")} ~${a.cooldownLeftMin} ${t("min", "мин")} (${t("fails", "сбоев")}: ${a.fails})`
    }
    return `• ${a.label} — ${t("ready", "готов")}`
  })
}

function Indicator(props: { context: any; sessionID?: string }) {
  const context = props.context
  const usage = createMemo(() => {
    const sid = props.sessionID
    if (!sid) return undefined
    try {
      const messages = context.data.session.message.list(sid) ?? []
      let last: any = undefined
      for (let i = messages.length - 1; i >= 0; i--) {
        const m: any = messages[i]
        if (m && m.type === "assistant" && m.tokens) {
          last = m
          break
        }
      }
      if (!last) return undefined
      const tk = last.tokens
      const tokens =
        Math.max(0, Number(tk.input) || 0) +
        Math.max(0, Number(tk.output) || 0) +
        Math.max(0, Number(tk.reasoning) || 0) +
        Math.max(0, Number(tk.cache?.read) || 0) +
        Math.max(0, Number(tk.cache?.write) || 0)
      if (tokens <= 0) return undefined
      let limit = 0
      try {
        const loc = context.data.session.get?.(sid)?.location ?? context.location ?? context.data.location.default()
        const models = context.data.location.model.list(loc) ?? []
        const model = models.find(
          (m: any) => m.providerID === last.model?.providerID && m.id === last.model?.id,
        )
        limit = Number(model?.limit?.context) || 0
      } catch {}
      const percent = limit > 0 ? Math.round((tokens / limit) * 100) : undefined
      return { tokens, percent }
    } catch {
      return undefined
    }
  })

  return (
    <Show when={usage()}>
      {(u) => (
        <text fg={context.theme.text.muted}>
          {`OC Free · ${fmt(u().tokens)}${u().percent !== undefined ? ` (${u().percent}%)` : ""}`}
        </text>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-free-limit.tui",
  async setup(context: any) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-free-limit.rotate",
          title: t("OpenCode Free: switch account", "OpenCode Free: сменить аккаунт"),
          description: t(
            "Switch to the next account without a new chat",
            "Переключиться на следующий аккаунт без нового чата",
          ),
          group: "OpenCode Free",
          slash: { name: "rotate-account" },
          run: async () => {
            try {
              const sid = currentSessionID(context)
              const out = await rpc(context, "rotate", sid ? { sessionID: sid } : {})
              if (out?.ok === false) return toast(context, String(out.error ?? "failed"), "error")
              toast(
                context,
                t(`Account switched: ${out.account}`, `Аккаунт сменён: ${out.account}`),
                "success",
              )
            } catch (e) {
              toast(context, String(e), "error")
            }
          },
        },
        {
          id: "opencode-free-limit.accounts",
          title: t("OpenCode Free: accounts", "OpenCode Free: аккаунты"),
          description: t("Show accounts, cooldowns and the active one", "Показать аккаунты, кулдауны и активный"),
          group: "OpenCode Free",
          slash: { name: "accounts" },
          run: async () => {
            try {
              const out = await rpc(context, "accounts", {})
              const accounts = Array.isArray(out?.accounts) ? out.accounts : []
              const lines = accountLines(accounts)
              const title = `${t("OpenCode Free accounts", "Аккаунты OpenCode Free")} (${accounts.length})`
              const message = lines.length ? lines.join("\n") : t("No accounts found", "Аккаунты не найдены")
              await context.ui.dialog.alert({ title, message })
            } catch (e) {
              toast(context, String(e), "error")
            }
          },
        },
        {
          id: "opencode-free-limit.auto-reset",
          title: t("OpenCode Free: auto-reset", "OpenCode Free: авто-сброс"),
          description: t(
            "Toggle automatic account switching on a free limit (on|off)",
            "Включить/выключить автосмену аккаунта при лимите (on|off)",
          ),
          group: "OpenCode Free",
          slash: { name: "auto-reset", arguments: true },
          run: async (input?: string) => {
            try {
              const arg = String(input ?? "").trim().toLowerCase()
              let enabled: boolean
              if (arg === "on" || arg === "вкл" || arg === "1" || arg === "true") enabled = true
              else if (arg === "off" || arg === "выкл" || arg === "0" || arg === "false") enabled = false
              else {
                const st = await rpc(context, "status", {})
                enabled = !st?.autoReset
              }
              await rpc(context, "setAutoReset", { enabled })
              toast(
                context,
                enabled
                  ? t("Auto-reset enabled", "Авто-сброс включён")
                  : t("Auto-reset disabled", "Авто-сброс выключен"),
                "success",
              )
            } catch (e) {
              toast(context, String(e), "error")
            }
          },
        },
        {
          id: "opencode-free-limit.brief",
          title: t("OpenCode Free: show brief", "OpenCode Free: показать конспект"),
          description: t("Show the latest context handoff brief", "Показать последний конспект переноса контекста"),
          group: "OpenCode Free",
          slash: { name: "brief" },
          run: async () => {
            try {
              const sid = currentSessionID(context)
              const out = await rpc(context, "brief", sid ? { sessionID: sid } : {})
              if (!out?.exists) {
                return toast(
                  context,
                  t(
                    "No brief yet — it appears after the first handoff to a new chat",
                    "Конспекта пока нет — он появится после первого переноса в новый чат",
                  ),
                )
              }
              const text = String(out.text ?? "")
              const preview = text.length > 2400 ? text.slice(0, 2400) + "\n…" : text
              const stats = `${fmt(Number(out.chars) || text.length)} ${t("chars", "знаков")} · ≈${fmt(Number(out.tokensEst) || 0)} ${t("tokens", "токенов")}`
              await context.ui.dialog.alert({
                title: `${t("Previous work brief", "Конспект предыдущей работы")} · ${stats}`,
                message: preview,
              })
            } catch (e) {
              toast(context, String(e), "error")
            }
          },
        },
        {
          id: "opencode-free-limit.status",
          title: t("OpenCode Free: status", "OpenCode Free: статус"),
          description: t(
            "Active account, context usage and brief stats",
            "Активный аккаунт, контекст и размер конспекта",
          ),
          group: "OpenCode Free",
          slash: { name: "limit-status" },
          run: async () => {
            try {
              const sid = currentSessionID(context)
              const [st, ctx] = await Promise.all([
                rpc(context, "status", {}),
                rpc(context, "context", sid ? { sessionID: sid } : {}),
              ])
              const lines = [
                `${t("Active account", "Активный аккаунт")}: ${st?.active || t("unknown", "неизвестен")} (${st?.accountCount ?? "?"})`,
                `${t("Auto-reset", "Авто-сброс")}: ${st?.autoReset ? t("on", "вкл") : t("off", "выкл")} · ${t("same chat", "один чат")}: ${st?.singleChat !== false ? t("on", "вкл") : t("off", "выкл")} · ${t("cooldown", "кулдаун")}: ${st?.cooldownMinutes ?? "?"} ${t("min", "мин")}`,
                `${t("Context", "Контекст")}: ${ctx?.tokens ? `${fmt(ctx.tokens)} / ${fmt(ctx.limit)} (${ctx.percent}%)` : t("no data yet", "пока нет данных")}`,
                `${t("Brief", "Конспект")}: ${ctx?.briefExists ? `${fmt(ctx.briefChars)} ${t("chars", "знаков")} · ≈${fmt(ctx.briefTokens)} ${t("tokens", "токенов")}` : t("none", "нет")}`,
              ]
              await context.ui.dialog.alert({ title: "OpenCode Free · " + t("status", "статус"), message: lines.join("\n") })
            } catch (e) {
              toast(context, String(e), "error")
            }
          },
        },
      ],
    }))

    try {
      context.ui.slot({
        append: "prompt.footer.status",
        render: (props: any) => <Indicator context={context} sessionID={props?.sessionID} />,
      })
    } catch {}
  },
})
