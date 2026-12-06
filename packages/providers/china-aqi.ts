const pollutants = ['so2', 'no2', 'co', 'o3', 'pm10', 'pm2_5'] as const;
type Pollutant = typeof pollutants[number];
type AveragingPeriod = 'hourly' | 'daily';

/** All six concentrations are in µg/m³, including carbon monoxide. */
export type ChinaAqiConcentrations = Readonly<Record<Pollutant, number | null>>;
export type ChinaAqiReport = Readonly<{ aqi: number | null; validPollutants: number }>;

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
  const report = calculateChinaAqiReport(period, concentrations);
  return report?.validPollutants === pollutants.length ? report.aqi : null;
}

/** Apply the HJ 633–2026 reporting rule to already averaged concentrations. */
export function calculateChinaAqiReport(
  period: AveragingPeriod,
  concentrations: ChinaAqiConcentrations,
): ChinaAqiReport | null {
  if (period !== 'hourly' && period !== 'daily') return null;
  let index = 1;
  let validPollutants = 0;
  for (const pollutant of pollutants) {
    const concentration = concentrations[pollutant];
    if (typeof concentration !== 'number' || !Number.isFinite(concentration) || concentration < 0) continue;
    validPollutants++;
    const rounded = roundConcentration(concentration, pollutant);
    index = Math.max(index, individualIndex(rounded, concentrationBreakpoints[period][pollutant]));
  }
  // HJ 633 §5.3.1 permits incomplete reports only if the available pollutants put the AQI above 100.
  return { aqi: validPollutants === pollutants.length || index > 100 ? index : null, validPollutants };
}

function roundedMeanConcentration(
  hours: readonly (ChinaAqiConcentrations | null)[],
  pollutant: Pollutant,
  minimumHours: number,
): number | null {
  let total = 0n;
  let scale = 0;
  let count = 0;
  for (const hour of hours) {
    const value = hour?.[pollutant];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;

    // Accumulate decimal values exactly so a binary sum cannot turn a tie into an exceedance.
    const [decimal = '0', exponent = '0'] = value.toString().split('e');
    const point = decimal.indexOf('.');
    const decimalPlaces = point === -1 ? 0 : decimal.length - point - 1;
    const valueScale = decimalPlaces - Number(exponent);
    if (valueScale > scale) {
      total *= 10n ** BigInt(valueScale - scale);
      scale = valueScale;
    }
    total += BigInt(decimal.replace('.', '')) * 10n ** BigInt(scale - valueScale);
    count++;
  }
  if (count < minimumHours) return null;

  const quantum = pollutant === 'co' ? 100n : 1n;
  const divisor = 10n ** BigInt(scale) * BigInt(count) * quantum;
  const lower = total / divisor;
  const doubledRemainder = 2n * (total % divisor);
  const roundUp = doubledRemainder > divisor || (doubledRemainder === divisor && lower % 2n !== 0n);
  return Number((lower + BigInt(roundUp)) * quantum);
}

/**
 * Offline calculation for one natural day's quality-checked hourly means.
 * Supply 24 slots for hours ending at 01:00 through 24:00. Use null for
 * unavailable hours or pollutants. Concentrations must meet GB 3095's
 * reference-state requirements. The area class selects the ozone limit.
 */
export function calculateDailyChinaAqiFromHourlyMeans(
  hours: readonly (ChinaAqiConcentrations | null)[],
  areaClass: 1 | 2,
): number | null {
  const report = calculateDailyChinaAqiReportFromHourlyMeans(hours, areaClass);
  return report?.validPollutants === pollutants.length ? report.aqi : null;
}

/** Apply the daily reporting rule after validating each pollutant's averaging period. */
export function calculateDailyChinaAqiReportFromHourlyMeans(
  hours: readonly (ChinaAqiConcentrations | null)[],
  areaClass: 1 | 2,
): ChinaAqiReport | null {
  if (hours.length !== 24 || (areaClass !== 1 && areaClass !== 2)) return null;

  let validOzoneWindows = 0;
  let maximumOzone = 0;
  // GB 3095 Table 4 and HJ 663 Appendix A.1. Each window stays within the day.
  for (let endHour = 8; endHour <= 24; endHour++) {
    const mean = roundedMeanConcentration(hours.slice(endHour - 8, endHour), 'o3', 6);
    if (mean === null) continue;
    maximumOzone = Math.max(maximumOzone, mean);
    validOzoneWindows++;
  }

  // HJ 663 §6.1.2 and §6.3.3. GB 3095 Table 1 supplies the applicable limit.
  const ozoneLimit = areaClass === 1 ? 100 : 160;
  const ozone = validOzoneWindows >= 14 || maximumOzone > ozoneLimit ? maximumOzone : null;

  return calculateChinaAqiReport('daily', {
    so2: roundedMeanConcentration(hours, 'so2', 20),
    no2: roundedMeanConcentration(hours, 'no2', 20),
    co: roundedMeanConcentration(hours, 'co', 20),
    o3: ozone,
    pm10: roundedMeanConcentration(hours, 'pm10', 20),
    pm2_5: roundedMeanConcentration(hours, 'pm2_5', 20),
  });
}
