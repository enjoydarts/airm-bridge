const pollutants = ['so2', 'no2', 'co', 'o3', 'pm10', 'pm2_5'] as const;
type Pollutant = typeof pollutants[number];
type AveragingPeriod = 'hourly' | 'daily';

/** All six concentrations are in µg/m³, including carbon monoxide. */
export type ChinaAqiConcentrations = Readonly<Record<Pollutant, number | null>>;

// HJ 633–2026 Table 3. Zero is the common origin. The CO columns are in µg/m³ here.
const indexBreakpoints = [50, 100, 150, 200, 300, 400, 500];
const particulateBreakpoints = {
  pm10: [50, 120, 250, 350, 420, 500, 600],
  pm2_5: [35, 60, 115, 150, 250, 350, 500],
};
const concentrationBreakpoints: Record<AveragingPeriod, Record<Pollutant, readonly number[]>> = {
  hourly: {
    so2: [150, 500, 650, 800],
    no2: [100, 200, 700, 1200, 2340, 3090, 3840],
    co: [5000, 10000, 35000, 60000, 90000, 120000, 150000],
    o3: [160, 200, 300, 400, 800, 1000, 1200],
    ...particulateBreakpoints,
  },
  daily: {
    so2: [50, 150, 475, 800, 1600, 2100, 2620],
    no2: [40, 80, 180, 280, 565, 750, 940],
    co: [2000, 4000, 14000, 24000, 36000, 48000, 60000],
    o3: [100, 160, 215, 265, 800],
    ...particulateBreakpoints,
  },
};

function roundConcentration(concentration: number, pollutant: Pollutant): number {
  // CO rounds to 0.1 mg/m³ = 100 µg/m³. GB/T 8170 rounds ties to even.
  const quantum = pollutant === 'co' ? 100 : 1;
  const lower = Math.floor(concentration / quantum);
  const midpoint = (lower + 0.5) * quantum;
  const roundUp = concentration > midpoint || (concentration === midpoint && lower % 2 !== 0);
  return (lower + Number(roundUp)) * quantum;
}

function individualIndex(concentration: number, limits: readonly number[]): number {
  let lowerLimit = 0;
  let lowerIndex = 0;
  for (const [position, upperIndex] of indexBreakpoints.entries()) {
    const upperLimit = limits[position];
    if (upperLimit === undefined) break;
    if (concentration <= upperLimit) {
      const numerator = (concentration - lowerLimit) * (upperIndex - lowerIndex);
      return lowerIndex + Math.ceil(numerator / (upperLimit - lowerLimit));
    }
    lowerLimit = upperLimit;
    lowerIndex = upperIndex;
  }
  // Table 3 caps hourly SO₂ at 200 and daily eight-hour O₃ at 300.
  return lowerIndex;
}

/**
 * Offline calculation for complete, already averaged inputs under HJ 633–2026.
 * Hourly inputs are one-hour means. Daily inputs are local-day means, with O₃
 * supplied as the maximum valid rolling eight-hour mean within that day.
 * Missing or invalid concentrations leave the result unavailable.
 */
export function calculateChinaAqi(period: AveragingPeriod, concentrations: ChinaAqiConcentrations): number | null {
  if (period !== 'hourly' && period !== 'daily') return null;
  let index = 1;
  for (const pollutant of pollutants) {
    const concentration = concentrations[pollutant];
    if (typeof concentration !== 'number' || !Number.isFinite(concentration) || concentration < 0) return null;
    const rounded = roundConcentration(concentration, pollutant);
    index = Math.max(index, individualIndex(rounded, concentrationBreakpoints[period][pollutant]));
  }
  return index;
}
