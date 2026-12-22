import type { SilenceAnalysis } from '../types';

const secs = (n: number) => `${Number(n.toFixed(2))} s`;

/**
 * Why Trim silence left a clip alone, in terms the user can act on. It used
 * to say only "No dead air worth cutting", which read as "the feature is
 * broken" on a take with an obvious pause.
 */
export function noDeadAirMessage(
  clipName: string,
  analysis: Pick<SilenceAnalysis, 'gateDb' | 'thresholdDb' | 'noiseFloorDb' | 'longestPauseSeconds' | 'minSilenceSeconds'>,
  minSilenceSeconds: number,
): string {
  const min = analysis.minSilenceSeconds ?? minSilenceSeconds;
  const gate = analysis.gateDb ?? analysis.thresholdDb;
  const below = Number.isFinite(gate) ? ` below ${gate} dB` : '';
  const longest = Number(analysis.longestPauseSeconds);
  const heard = Number.isFinite(longest) && longest > 0
    ? ` The longest pause is ${secs(longest)}${longest < min ? '' : ' but it sits at the very start or end, inside the kept pad'}.`
    : ' It never goes quiet.';
  const floor = Number.isFinite(analysis.noiseFloorDb) ? ` Room tone is about ${analysis.noiseFloorDb} dB.` : '';
  const hint = Number.isFinite(longest) && longest > 0.1 && longest < min
    ? ` Lower "Min silence" to ${secs(Math.max(0.1, Math.floor(longest * 20) / 20))} in Trim silence settings to cut it.`
    : ' Try a lower "Min silence" or a higher threshold in Trim silence settings.';
  return `No pauses of ${secs(min)} or longer${below} in "${clipName}".${heard}${floor}${hint}`;
}
