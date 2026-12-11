import type { ResearchItem } from "../../../../../packages/neoread-core/src/research-daily";
export function checkItem(item: unknown): string | null;
export function checkNarrative(item: Extract<ResearchItem, {kind:"classic"}>): string | null;
export function checkLearningSteps(item: Extract<ResearchItem, {kind:"classic"}>): string | null;
