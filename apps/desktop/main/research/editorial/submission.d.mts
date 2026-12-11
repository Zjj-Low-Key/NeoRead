import type { ResearchItem } from "../../../../../packages/neoread-core/src/research-daily";
export function checkItem(item: unknown, customMath?: boolean): string | null;
export function checkNarrative(item: ResearchItem): string | null;
export function checkLearningSteps(item: ResearchItem, customMath?: boolean): string | null;
