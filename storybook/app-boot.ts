export { shim } from './runtime.ts';
import { installNative } from '../src/app/native.ts';
import { useAppReadingDefaults } from '../src/features/reading/settings.ts';
useAppReadingDefaults();
installNative();
export const navigation = { beforeLeave: async () => undefined };
export const readerUrl = (url: string) => `read.html?u=${encodeURIComponent(url)}`;
export const isExternal = () => false;
export const go = async (url: string) => { console.info('[Storybook navigation]', url); };
