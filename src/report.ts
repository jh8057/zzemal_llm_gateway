import { Pool } from "pg";
import { loadReportConfig } from "./config.js";
import { formatReport, readWeeklyReport } from "./weekly-report.js";

const db = new Pool({
  connectionString: loadReportConfig().databaseUrl,
  connectionTimeoutMillis: 5_000,
});
try {
  console.log(formatReport(await readWeeklyReport(db)));
} catch (error) {
  // 42P01: 테이블이 없다. 테이블은 워커가 처음 시작할 때 만든다.
  if ((error as { code?: unknown }).code !== "42P01") throw error;
  console.error("calls 테이블이 없습니다. 워커(npm run dev:worker)를 먼저 실행하세요.");
  process.exitCode = 1;
} finally {
  await db.end();
}
