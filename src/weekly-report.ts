import type { Pool } from "pg";

export interface ReportRow {
  /** 합계 줄이면 null. */
  model: string | null;
  requests: number;
  /** 가격을 아는 요청이 하나도 없으면 null. */
  costUsd: number | null;
  /** 비용을 모르는 요청 수. */
  unpriced: number;
  /** 끝까지 받은 정상 응답의 평균. 없으면 null. */
  averageLatencyMs: number | null;
  /** 캐시를 건너뛴 요청은 뺀다. 남는 요청이 없으면 null. */
  cacheHitRatio: number | null;
}

const WEEKLY = `
  SELECT model,
         count(*)::int AS requests,
         sum(cost_usd)::float8 AS "costUsd",
         (count(*) FILTER (WHERE cost_usd IS NULL))::int AS unpriced,
         (avg(latency_ms) FILTER (WHERE status = 200 AND completed))::float8 AS "averageLatencyMs",
         (avg((cache = 'hit')::int) FILTER (WHERE cache <> 'bypass'))::float8 AS "cacheHitRatio"
  FROM calls
  WHERE at >= now() - interval '7 days'
  GROUP BY ROLLUP (model)
  HAVING count(*) > 0
  ORDER BY grouping(model), sum(cost_usd) DESC NULLS LAST, model
`;

/** 지난 7일의 모델별 사용량. 비용이 큰 순서이고 마지막 줄은 합계다. 기록이 없으면 비어 있다. */
export async function readWeeklyReport(db: Pool): Promise<ReportRow[]> {
  return (await db.query<ReportRow>(WEEKLY)).rows;
}

/** 터미널에서 줄이 맞고, 문서에 붙이면 Markdown 표가 되는 문자열로 만든다. */
export function formatReport(rows: ReportRow[]): string {
  if (rows.length === 0) return "지난 7일 동안의 호출 기록이 없습니다.";
  const table = [
    ["모델", "요청", "비용(USD)", "평균 지연(ms)", "캐시 적중률"],
    ...rows.map((row) => [
      row.model === null ? "합계" : printable(row.model),
      row.requests.toLocaleString("en-US"),
      row.costUsd?.toFixed(4) ?? "-",
      row.averageLatencyMs?.toFixed(0) ?? "-",
      row.cacheHitRatio === null ? "-" : `${(row.cacheHitRatio * 100).toFixed(1)}%`,
    ]),
  ];
  const widths = table[0]!.map((_, i) => Math.max(...table.map((cells) => width(cells[i]!))));
  const lines = table.map((cells) => {
    const padded = cells.map((cell, i) => {
      const space = " ".repeat(widths[i]! - width(cell));
      return i === 0 ? cell + space : space + cell;
    });
    return `| ${padded.join(" | ")} |`;
  });
  const rule = widths.map((w, i) => (i === 0 ? "-".repeat(w) : `${"-".repeat(w - 1)}:`));
  lines.splice(1, 0, `| ${rule.join(" | ")} |`);

  const unpriced = rows.at(-1)!.unpriced;
  if (unpriced > 0) lines.push("", `가격을 모르는 요청 ${unpriced}개의 비용은 빠져 있습니다.`);
  return lines.join("\n");
}

/** 모델 이름은 호출자가 적은 값이라 터미널을 조작하는 제어 문자나 표를 깨는 문자가 있을 수 있다. */
const printable = (text: string) => text.replace(/\p{C}/gu, "?").replaceAll("|", "\\|");

/** 터미널에서 차지하는 칸 수. 한글과 한자 등은 두 칸이다. */
const width = (text: string) =>
  [...text].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/.test(char) ? 2 : 1), 0);
