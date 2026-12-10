import { isResearchAgent, isStudyKind, studyAgent, studyKinds, type ResearchSchedule } from "../../../../packages/neoread-core/src/research-daily";
import { validResearchDate } from "./archive";

const day = 24 * 60 * 60 * 1000;
const beijing = 8 * 60 * 60 * 1000;
export const researchDay = (now: number) => new Date(now + beijing).toISOString().slice(0, 10);

export function validSchedule(value: unknown): value is ResearchSchedule {
  const schedule = value as ResearchSchedule;
  return !!schedule && typeof schedule.enabled === "boolean" && typeof schedule.time === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time) &&
    (schedule.startDate === undefined || validResearchDate(schedule.startDate)) &&
    (schedule.agent === "" || isResearchAgent(schedule.agent)) &&
    (schedule.agents === undefined || (!!schedule.agents && typeof schedule.agents === "object" && !Array.isArray(schedule.agents) &&
      Object.entries(schedule.agents).every(([kind, agent]) => isStudyKind(kind) && isResearchAgent(agent)))) &&
    (!schedule.enabled || studyKinds.every(kind => studyAgent(schedule, kind)));
}

export function researchDeadline(now: number, time: string, handled: boolean, startDate?: string) {
  const scheduled = Date.parse(`${researchDay(now)}T${time}:00+08:00`);
  const start = startDate ? Date.parse(`${startDate}T${time}:00+08:00`) : scheduled;
  return Math.max(start, handled ? scheduled + day : Math.max(now, scheduled));
}
