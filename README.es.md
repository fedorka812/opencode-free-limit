<p align="center">
  <img src="assets/banner.svg" alt="OpenCode Free Unlimited" width="100%">
</p>

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-555?style=flat-square"></a>
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-555?style=flat-square"></a>
  <a href="README.de.md"><img alt="Deutsch" src="https://img.shields.io/badge/Deutsch-555?style=flat-square"></a>
  <a href="README.es.md"><img alt="Español" src="https://img.shields.io/badge/Espa%C3%B1ol-2f81f7?style=flat-square"></a>
  <a href="README.zh.md"><img alt="中文" src="https://img.shields.io/badge/%E4%B8%AD%E6%96%87-555?style=flat-square"></a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.9.0-orange">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="OpenCode Desktop" src="https://img.shields.io/badge/OpenCode-Desktop-6c5ce7">
  <img alt="plugin API" src="https://img.shields.io/badge/plugin%20API-1.22-blue">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
</p>

**OpenCode Free Unlimited** es un plugin local para [OpenCode Desktop](https://opencode.ai) que hace que los modelos gratuitos parezcan ilimitados: cuando se agota la cuota gratuita de la cuenta actual de OpenCode, el plugin cambia a la siguiente cuenta con sesión iniciada y **continúa en el mismo chat** — o, si el modo de un solo chat está desactivado, en un nuevo chat de continuación con un resumen compacto. Con un clic o totalmente automático.

> Una carpeta de plugin, sin proxy, sin servidores externos, sin telemetría. Todo funciona dentro de OpenCode con tus propias cuentas.

---

## Funciones

- **Modo de un solo chat (predeterminado)** — al alcanzar el límite gratuito cambia de cuenta, asigna al chat una nueva afinidad de sesión nativa y reintenta la misma solicitud: mismo chat, mismo mensaje, mismo historial.
- **Seguimiento inteligente del tiempo de espera** — el final de la espera se elige de la fuente más fiable: hora de restablecimiento en el error (`resetsAt` o texto como «They reset at 21:00»), hora diaria aprendida, historial de recuperación de la cuenta o la estimación configurada. `retryAfter` no se usa a propósito (el gateway lo aleatoriza).
- **Diálogo «Todas las cuentas en espera»** — en modo de un solo chat nunca se abre un chat nuevo automáticamente. Si no hay cuentas listas, aparece una ventana con cuántas están en espera, el próximo restablecimiento y su cuenta, y **Añadir cuenta…**; tras agotar los reintentos también aparece **Intentar de nuevo**.
- **Añadir cuentas y comprobar duplicados** — inicio de sesión con el código de dispositivo oficial de OpenCode. Si la cuenta ya está en la lista, se restaura la cuenta activa anterior y se elimina la credencial duplicada.
- **Indicador de contexto** — el botón sobre la entrada muestra el uso del contexto (`OpenCode Free · 50 %`).
- **Idioma de la interfaz** — seleccionable en los ajustes del plugin: Automático (OpenCode), English, Русский, Deutsch, Español, 中文.
- **Resumen y notificaciones** — línea de estado «Listas / en espera / próximo restablecimiento» en ajustes; las notificaciones del sistema se pueden desactivar.
- **Reserva con resumen** (solo `singleChat: false`) — un chat nuevo recibe un resumen compacto (objetivo, estado, últimos turnos, archivos, git) en vez de todo el historial.
- **Local y transparente** — código TypeScript legible, `reset-limit.log` en texto plano, sin datos que salgan de tu equipo salvo las peticiones normales de OpenCode.

## Cómo funciona

1. Ante `provider.free-limit` la cuenta actual se marca «en espera»; la hora de restablecimiento sale del error, la hora diaria, el historial de recuperación o la estimación.
2. El plugin elige la siguiente cuenta preferida (orden en `settings.json`), la activa y espera un momento a que se actualice el catálogo de modelos.
3. **Ruta de un solo chat:** el plugin genera una afinidad de sesión nativa nueva, la guarda en `state.json` y el hook `model.request` reescribe las cuatro cabeceras de afinidad para todas las peticiones de ese chat. El hook `retry` permite que OpenCode repita la misma llamada — sin chat nuevo.
4. Si todas las cuentas están en espera, no se abre ningún chat nuevo: la interfaz muestra el aviso con **Añadir cuenta…** (y **Intentar de nuevo** cuando se agotan los reintentos).
5. **Reserva** (`singleChat: false` o cambio manual al modo antiguo): se crea un chat nuevo con un resumen compacto; la copia queda en `last-handoff.md`.
6. Tras una respuesta correcta se limpian el tiempo de espera y el contador de reintentos, y se aprende el tiempo de recuperación observado.

## Requisitos

- OpenCode **Desktop** con la API de plugins GUI **contract 1.22** (probado con Desktop 2.x / CLI 2.7.0). La parte de terminal (`tui.tsx`) necesita una CLI con soporte de `@opencode/plugin/tui` (2.7.0+).
- Al menos una cuenta de OpenCode con sesión iniciada; para cambiar sin pausas, 3–5 cuentas.

## Instalación

1. Copia la carpeta del plugin en `~/.config/opencode/plugins/opencode-free-limit` (Windows: `%USERPROFILE%\.config\opencode\plugins\opencode-free-limit`). La carpeta debe contener `plugin.toml`, `index.ts`, `init.ts` e `i18n.ts`; `tui.tsx` y `locales/` se cargan automáticamente.
2. También puedes declararlo en `opencode.json`:

```json
{
  "plugins": ["file:///C:/Users/you/.config/opencode/plugins/opencode-free-limit/plugin.toml"]
}
```

3. En Windows, `.\scripts\install.ps1` ayuda con la copia.
4. Reinicia OpenCode Desktop y acepta el aviso de confianza.

## Ajustes (`settings.json`)

`settings.json` es opcional; sin archivo se usan los valores predeterminados. La interfaz escribe el archivo al cambiar ajustes.

| Clave | Tipo | Descripción |
| --- | --- | --- |
| `accountOrder` | `string[]` | Orden preferido de rotación (etiquetas/correos de cuenta). |
| `skipCredentials` | `string[]` | IDs de credenciales que se deben ignorar. |
| `singleChat` | `boolean` | Continuar en el mismo chat (predeterminado `true`). `false` = chat nuevo con resumen. |
| `notifyOnReset` | `boolean` | Notificación del sistema tras un restablecimiento (predeterminado `true`). |
| `language` | `string` | Idioma de la interfaz del plugin: `auto`, `en`, `ru`, `de`, `es`, `zh`. Predeterminado `auto`. |
| `cooldownMode` | `"smart" \| "learned" \| "estimate" \| "off"` | Cómo se elige el tiempo de espera. |
| `cooldownMinutes` | `number` | Estimación de reserva en minutos (predeterminado `480`, `0` = sin estimación). |
| `handoffBudgetChars` | `number` | Tamaño máximo del resumen (predeterminado `24000`). |
| `includeGitStatus` | `boolean` | Incluir `git status` / `git diff --stat` en el resumen. |
| `maxAutoResetChain` | `number` | Límite de reintentos automáticos encadenados. |

## Uso

| Dónde | Acción |
| --- | --- |
| Botón **OpenCode Free · NN%** | Uso del contexto · *Restablecer límite y continuar* · *Cambiar de cuenta* · *Cuentas (N)* · *Añadir cuenta…* · *Auto-restablecimiento: activado/desactivado* · *Ajustes y cuentas…* |
| Comandos de barra (GUI) | `/reset-limit [texto]` · `/rotate-account` · `/accounts` · `/add-account` · `/auto-reset on\|off` |
| TUI (`tui.tsx`) | `/rotate-account` · `/accounts` · `/auto-reset [on\|off]` · `/limit-status` · indicador de contexto al pie |
| Ajustes | **Ajustes → OpenCode Free**: estado, resumen, cuentas, modo de un solo chat, espera, idioma, notificaciones, desactivación completa |
| Auto-restablecimiento | Ante `provider.free-limit` cambia de cuenta y reintenta en el mismo chat; si todas están en espera aparece el diálogo |

## Archivos

| Archivo | Propósito |
| --- | --- |
| `index.ts` | Parte del servidor: `/reset-limit`, RPC, hooks, tiempos de espera, avisos, rotación de cuentas, comprobación de duplicados. |
| `usage.ts` | Informe por cuenta desde la base local de OpenCode (solo lectura): mensajes, tokens, cache, limites, ultima actividad, 24 h / 5 h. Usado por el RPC `usage` y `/usage`. |
| `cooldown.ts` | Lógica pura de espera (detección de horas de reinicio, modos); pruebas en `scripts/test-cooldown.ts`. |
| `init.ts` | GUI de Desktop: botón, página de ajustes, diálogos, selector de idioma, toasts. |
| `i18n.ts` | Catálogos de idioma incluidos para el selector (generados desde `locales/*.json`). |
| `tui.tsx` | Interfaz de terminal. |
| `locales/*.json` | Traducciones (en, ru, de, es, zh); `node scripts/build-i18n.mjs` actualiza `i18n.ts`. |
| `plugin.toml` | Manifiesto GUI (contract 1.22, store `auto-reset`). |
| `settings.example.json` | Ejemplo de `settings.json`. |

## Solución de problemas

- **El chat sigue mostrando el límite tras cambiar:** en modo de un solo chat pulsa *Restablecer límite y continuar* o envía `/reset-limit`. Con el modo de un solo chat desactivado, sigue en el chat de continuación.
- **Se salta una cuenta:** está en espera; en la lista ves el tiempo restante y su origen. Cambia el modo a *Solo estimación* con un valor menor o *Desactivado* para reintentar antes.
- **Todas las cuentas en espera:** el diálogo muestra el próximo restablecimiento; añade una cuenta nueva y vuelve a enviar el mensaje.
- **El plugin no aparece:** comprueba que `plugin.toml`, `index.ts`, `init.ts` e `i18n.ts` están en la carpeta del plugin, que `opencode.json` no contiene `"-opencode-free-limit"` y reinicia Desktop.
- **Proxy para otros proveedores:** el plugin no borra variables de proxy; define `HTTPS_PROXY`/`HTTP_PROXY` y `NO_PROXY=127.0.0.1,localhost,::1` y reinicia OpenCode por completo.

Documentación detallada: [English](README.md) · [Русский](README.ru.md).

## Licencia

MIT
