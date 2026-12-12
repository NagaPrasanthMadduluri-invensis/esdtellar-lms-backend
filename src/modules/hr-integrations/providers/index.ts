import { bamboohr } from './bamboohr';
import { bitrix24 } from './bitrix24';
import { breathe } from './breathe';
import { factorial } from './factorial';
import type { HrProvider, HrProviderId } from './types';
import { workable } from './workable';
import { zohoPeople } from './zoho';

export const HR_PROVIDERS: Record<HrProviderId, HrProvider> = { bamboohr, breathe, workable, zoho_people: zohoPeople, factorialhr: factorial, bitrix24 };
export const HR_PROVIDER_IDS = Object.keys(HR_PROVIDERS) as HrProviderId[];

export function hrProvider(id: string): HrProvider | null {
  return (HR_PROVIDERS as Record<string, HrProvider>)[id] ?? null;
}

export * from './types';
export * from './errors';
