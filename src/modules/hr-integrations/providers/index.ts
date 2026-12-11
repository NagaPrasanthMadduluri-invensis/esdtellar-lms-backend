import { bamboohr } from './bamboohr';
import { breathe } from './breathe';
import type { HrProvider, HrProviderId } from './types';
import { workable } from './workable';

export const HR_PROVIDERS: Record<HrProviderId, HrProvider> = { bamboohr, breathe, workable };
export const HR_PROVIDER_IDS = Object.keys(HR_PROVIDERS) as HrProviderId[];

export function hrProvider(id: string): HrProvider | null {
  return (HR_PROVIDERS as Record<string, HrProvider>)[id] ?? null;
}

export * from './types';
export * from './errors';
