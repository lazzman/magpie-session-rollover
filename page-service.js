import { createPageServiceManager } from "./server/page-service.js"

const manager = createPageServiceManager()

export const SessionRolloverPage = async () => {
  await manager.ensureStarted()
  return {}
}
