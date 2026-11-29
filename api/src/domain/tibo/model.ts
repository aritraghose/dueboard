import * as Schema from "effect/Schema";
import { MODEL_FAMILIES } from "../core/ai-models.ts";
import { TIBO_EVENING_TIMES, TIBO_MORNING_TIMES } from "./tibo-constants.ts";

export * from "../core/ai-models.ts";
export * from "./tibo-constants.ts";
export const TiboMorningTime = Schema.Literals(TIBO_MORNING_TIMES);
export type TiboMorningTime = typeof TiboMorningTime.Type;
export const TiboEveningTime = Schema.Literals(TIBO_EVENING_TIMES);
export type TiboEveningTime = typeof TiboEveningTime.Type;
export const ModelFamily = Schema.Literals(MODEL_FAMILIES);
export type ModelFamily = typeof ModelFamily.Type;
