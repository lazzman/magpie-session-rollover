import { startPageService } from "./server/page-service.js"

let started

export const SessionRolloverPage = async () => {
  if (!started) {
    started = startPageService().catch(async (error) => {
      if (error.code === "EADDRINUSE") {
        try {
          const response = await fetch("http://127.0.0.1:3491/health", { redirect: "error", signal: AbortSignal.timeout(1000) })
          const health = await response.json()
          if (response.ok && health.service === "magpie-session-rollover" && health.version === 1) return
        } catch {}
      }
      started = undefined
      throw error
    })
  }
  await started
  return {}
}
