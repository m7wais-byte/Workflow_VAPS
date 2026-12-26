/** Cron Triggers (vite.config.ts registers them, worker/index.ts tells them apart). Times are UTC. */
/** The daily backup (server/backup.ts): 02:00 Oman time, and 03:00 in case the first run failed. */
export const BACKUP_CRON = "0 22,23 * * *";
/** Sends launch emails that VAPS approved (server/launch.ts). Almost always finds nothing to do. */
export const LAUNCH_CRON = "*/5 * * * *";
