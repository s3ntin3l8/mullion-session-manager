import type { ReactNode } from "react";
import type { TaskStats, TaskStatsTokenGroup } from "../../../src/shared/types.js";
import { formatDuration } from "../formatDuration.js";
import { roundLabel } from "../lib/roundLabels.js";
import {
  MIN_FOR_MEDIAN,
  basedOn,
  changeText,
  formatPercent,
  formatTokens,
  medianText,
  spreadDetail,
  tasksWord,
} from "./taskStatsText.js";

/** One headline number: value, change from the period before, what it rests on. */
function Figure({
  label,
  value,
  change,
  detail,
}: {
  label: string;
  value: string;
  change: string | null;
  detail: ReactNode;
}) {
  return (
    <section className="task-stats-figure" aria-label={label}>
      <h3>{label}</h3>
      <strong>{value}</strong>
      {change !== null && <span className="task-stats-change">{change}</span>}
      <span className="task-stats-detail">{detail}</span>
    </section>
  );
}

const dayLabel = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const formatDay = (date: string) => dayLabel.format(new Date(`${date}T00:00:00Z`));

function MergedChart({ days }: { days: TaskStats["current"]["days"] }) {
  const highest = Math.max(...days.map((d) => d.merged));
  // 30 bars leave no room for a figure over each.
  const showValues = days.length <= 7;
  return (
    <section aria-label="Merged tasks per day">
      <h3>Merged tasks per day</h3>
      <ol className="task-stats-chart">
        {days.map((d) => (
          <li key={d.date} title={`${formatDay(d.date)}: ${d.merged} merged`}>
            <span className="visually-hidden">
              {formatDay(d.date)}: {d.merged} merged
            </span>
            {showValues && (
              <span className="task-stats-chart-value" aria-hidden="true">
                {d.merged}
              </span>
            )}
            <span className="task-stats-chart-track" aria-hidden="true">
              <i style={{ height: `${(d.merged / Math.max(1, highest)) * 100}%` }} />
            </span>
          </li>
        ))}
      </ol>
      <div className="task-stats-axis" aria-hidden="true">
        <span>{formatDay(days[0]!.date)}</span>
        <span>Highest: {highest}</span>
        <span>{formatDay(days[days.length - 1]!.date)}</span>
      </div>
    </section>
  );
}

function TokenGroups({
  title,
  groups,
}: {
  title: string;
  groups: Array<TaskStatsTokenGroup & { name: string }>;
}) {
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      <ul className="task-stats-groups">
        {groups.map((g) => (
          <li key={g.name}>
            <div className="task-stats-group-head">
              <span>{g.name}</span>
              <span>{g.share === null ? "No data" : formatPercent(g.share)}</span>
            </div>
            <span className="task-stats-bar" aria-hidden="true">
              <i style={{ width: `${(g.share ?? 0) * 100}%` }} />
            </span>
            <span className="task-stats-detail">
              New input {formatTokens(g.newInput)} · Output {formatTokens(g.output)} · Cache reads{" "}
              {formatTokens(g.cacheRead)} · {tasksWord(g.taskCount)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Share({
  label,
  value,
  help,
}: {
  label: string;
  value: { count: number; share: number | null };
  help: string;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <strong>{value.share === null ? "No data" : formatPercent(value.share)}</strong>
        <span className="task-stats-detail">
          of {tasksWord(value.count)}. {help}
        </span>
      </dd>
    </div>
  );
}

export function TaskStatsSections({ stats }: { stats: TaskStats }) {
  const { current, previous, days } = stats;
  const { tokens } = current;
  const before = `the previous ${days} days`;
  const perDay = (n: number) => (n / days).toFixed(1);

  const mergedDiff = current.merged - previous.merged;
  // A change says what the earlier number rests on, like every other number.
  const rest = (count: number) => ` (${tasksWord(count)})`;
  const mergedChange =
    previous.merged === 0
      ? null
      : mergedDiff === 0
        ? `No change from ${before}${rest(previous.merged)}`
        : `${mergedDiff > 0 ? "Up" : "Down"} ${perDay(Math.abs(mergedDiff))} from ${before}${rest(previous.merged)}`;
  const waitingChange = changeText(current.waiting, previous.waiting, (diff) =>
    Math.abs(diff) < 1000
      ? `No change from ${before}`
      : `${formatDuration(Math.abs(diff))} ${diff > 0 ? "longer" : "shorter"} than ${before}`,
  );
  const tokenMedian = (p: TaskStats["current"]) => ({
    count: p.tokens.count,
    median: p.tokens.medianNewInputAndOutput,
  });
  const tokenChange = changeText(tokenMedian(current), tokenMedian(previous), (diff, was) => {
    if (was === 0) return null;
    const percent = Math.round((Math.abs(diff) / was) * 100);
    return percent === 0
      ? `No change from ${before}`
      : `${percent}% ${diff > 0 ? "more" : "fewer"} than ${before}`;
  });
  const tokenPart = (median: number | null) => medianText(tokens.count, median, formatTokens);

  return (
    <>
      <div className="task-stats-figures">
        <Figure
          label="Merged per day"
          value={perDay(current.merged)}
          change={mergedChange}
          detail={`${tasksWord(current.merged)} merged, today included`}
        />
        <Figure
          label="Waiting time (median)"
          value={medianText(current.waiting.count, current.waiting.median, formatDuration)}
          change={waitingChange && waitingChange + rest(previous.waiting.count)}
          detail={`Queued to first start. ${spreadDetail(current.waiting)}`}
        />
        <Figure
          label="Tokens per merged task (median)"
          value={tokenPart(tokens.medianNewInputAndOutput)}
          change={tokenChange && tokenChange + rest(previous.tokens.count)}
          detail={
            <>
              New input plus output. {basedOn(tokens.count)}
              {tokens.count >= MIN_FOR_MEDIAN && (
                <>
                  <br />
                  New input {tokenPart(tokens.medianNewInput)} · Output{" "}
                  {tokenPart(tokens.medianOutput)} · Cache reads {tokenPart(tokens.medianCacheRead)}
                </>
              )}
            </>
          }
        />
      </div>
      <p className="task-stats-coverage">
        Tokens: {tokens.count} of {tasksWord(current.merged)}. Usage is recorded for claude and
        codex only.
      </p>

      <MergedChart days={current.days} />

      <section aria-label="Working time">
        <h3>Working time (median)</h3>
        <dl className="task-stats-list">
          {(
            [
              ["First start to merge", current.working],
              ["Last review start to merge", current.reviewToMerge],
            ] as const
          ).map(([label, spread]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <strong>{medianText(spread.count, spread.median, formatDuration)}</strong>
                <span className="task-stats-detail">{spreadDetail(spread)}</span>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-label="First attempt">
        <h3>First attempt</h3>
        <dl className="task-stats-list">
          <Share
            label="Merged with no fix round"
            value={current.noFixRound}
            help="No round spent on review findings, CI, PR comments or a requested re-review."
          />
          <Share
            label="Had a suggestions round"
            value={current.suggestionsRound}
            help="Counted over tasks with recorded usage."
          />
        </dl>
      </section>

      {tokens.count > 0 && (
        <>
          <p className="task-stats-coverage">
            Token shares are of new input plus output. Cache reads are not part of them.
          </p>
          <TokenGroups
            title="Tokens by round type"
            groups={tokens.byRound.map((g) => ({
              ...g,
              name: roundLabel(g.roundReason, g.role),
            }))}
          />
          <TokenGroups
            title="Tokens by agent"
            groups={tokens.byAgent.map((g) => ({ ...g, name: g.agent }))}
          />
        </>
      )}
    </>
  );
}
