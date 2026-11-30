import { Area, AreaChart, Tooltip, XAxis, YAxis } from 'recharts';
import {
  getByokSparklineSeries,
  type ByokProviderUsage,
} from '../../brain/byokUsageStore';

interface ByokUsageSparklineProps {
  providerName: string;
  usage: ByokProviderUsage | undefined;
}

interface SparklineDatum {
  dateKey: string;
  shortDate: string;
  count: number;
}

function SparklineTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: SparklineDatum }>;
}) {
  const datum = payload?.[0]?.payload;
  if (!active || !datum) return null;
  return (
    <div className="px-2 py-1 rounded-[8px] bg-card border border-border shadow-sm text-[11px] font-mono tabular-nums text-text-primary whitespace-nowrap">
      <span>{datum.shortDate}:</span>{' '}
      <span className="font-semibold">{datum.count}</span>
    </div>
  );
}

export function ByokUsageSparkline({
  providerName,
  usage,
}: ByokUsageSparklineProps) {
  const rawSeries = getByokSparklineSeries(usage, 7);
  const data: SparklineDatum[] = rawSeries.map((point) => ({
    dateKey: point.dateKey,
    shortDate: point.dateKey.slice(5),
    count: point.count,
  }));
  const maxCount = Math.max(1, ...data.map((d) => d.count));
  const total7Days = data.reduce((sum, d) => sum + d.count, 0);

  return (
    <div className="inline-flex items-center gap-2 shrink-0">
      <span className="text-[11px] text-text-secondary whitespace-nowrap">
        7-Day Activity
      </span>
      <div
        role="img"
        aria-label={`7-Day Activity sparkline for ${providerName}`}
        className="w-[92px] h-[24px] shrink-0"
      >
        <AreaChart
          width={92}
          height={24}
          data={data}
          margin={{ top: 2, right: 2, bottom: 2, left: 2 }}
        >
          <XAxis dataKey="shortDate" hide />
          <YAxis domain={[0, maxCount]} hide />
          <Tooltip content={<SparklineTooltip />} />
          <Area
            type="monotone"
            dataKey="count"
            stroke="var(--efer-accent)"
            strokeWidth={1.75}
            fill="var(--efer-accent-soft)"
            fillOpacity={1}
            isAnimationActive={false}
            dot={false}
            activeDot={{ r: 2.5, fill: 'var(--efer-accent)', strokeWidth: 0 }}
          />
        </AreaChart>
      </div>
      <span className="sr-only">
        7-day total: {total7Days} {total7Days === 1 ? 'message' : 'messages'}
      </span>
    </div>
  );
}
