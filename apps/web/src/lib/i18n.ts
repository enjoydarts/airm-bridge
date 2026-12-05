import { createContext } from 'svelte';

export type Language = 'en' | 'ja';
export type Localized = readonly [english: string, japanese: string];

export const [useLanguage, setLanguageContext] = createContext<{
  language: () => Language;
  t: (english: string, japanese: string) => string;
}>();
