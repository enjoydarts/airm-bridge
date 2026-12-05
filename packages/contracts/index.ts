import { z } from 'zod';

export const paths = [
  '/daily/locate',
  '/daily/searchCity',
  '/daily/weatherNow',
  '/daily/hourlyForecasts',
  '/daily/dailyForecasts',
] as const;
export type CompatibilityPath = typeof paths[number];
export type Metric = 'weather' | 'aqi_us';

export const cityIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const cityId = z.string().regex(cityIdPattern);
const epoch = z.number().int().nonnegative();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const hour = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
const humidity = z.number().min(0).max(1);
const index = z.number().nonnegative();

const city = z.looseObject({
  city_id: cityId,
  name: z.string(),
  name_cn: z.string(),
  name_en: z.string(),
  name_cn_tw: z.string(),
  country: z.string(),
  country_cn: z.string(),
  country_en: z.string(),
  country_cn_tw: z.string(),
  area_first: z.string().optional(),
  area_cn_first: z.string().optional(),
  area_cn_second: z.string(),
  timezone: z.string(),
  timezone_gmt: z.string(),
  coordinate: z.looseObject({
    longitude: z.string(),
    latitude: z.string(),
  }),
});

const weatherNow = z.looseObject({
  city_id: cityId,
  city: z.looseObject({
    enAddress: z.looseObject({ country: z.string() }),
    timezone: z.string(),
    timezoneFmt: z.string(),
  }),
  weather: z.looseObject({
    pub_time: epoch,
    skycon: z.string(),
    temp_max: z.number(),
    temp_min: z.number(),
    temperature: z.number(),
    aqi: index,
    aqi_us: index,
    ultraviolet: index,
    vehicle_limit: z.looseObject({ type: z.string() }),
  }),
});

const measurement = (value: z.ZodNumber) => z.looseObject({
  datetime: hour, timestamp: epoch, value,
});
const summary = (value: z.ZodNumber) => z.looseObject({
  date, timestamp: epoch, max: value, min: value, avg: value,
});

const hourlyWeather = z.looseObject({
  datetime: hour,
  date: hour,
  timestamp: epoch,
  skycon: z.looseObject({ date: hour, value: z.string() }),
  temperature: measurement(z.number()),
  humidity: measurement(humidity),
});
const dailyWeather = z.looseObject({
  date,
  timestamp: epoch,
  skycon: z.looseObject({
    datetime: date, value: z.string(), day: z.string(), night: z.string(),
  }),
  temperature: summary(z.number()),
  humidity: summary(humidity),
});
const hourlyAqi = z.looseObject({ datetime: hour, timestamp: epoch, value: index, date: hour });
const dailyAqi = z.looseObject({ date, timestamp: epoch, max: index, min: index });

const success = <T extends z.ZodType>(data: T) => z.looseObject({
  code: z.literal(0), data,
});

export const fixtureSet = z.object({
  locate: success(city),
  searchCity: success(z.looseObject({ device: z.array(city) })),
  weatherNow: success(weatherNow),
  hourlyWeather: success(z.array(hourlyWeather)),
  dailyWeather: success(z.array(dailyWeather)),
  hourlyAqiUs: success(z.array(hourlyAqi)),
  dailyAqiUs: success(z.array(dailyAqi)),
}).refine((set) => set.locate.data.city_id === set.weatherNow.data.city_id);
export type FixtureSet = z.infer<typeof fixtureSet>;
