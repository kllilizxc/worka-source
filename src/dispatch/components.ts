import type { DispatchHandlers } from "./types";
import { text, isObject, wireValue } from "../service-helpers";
export const componentHandlers = {
  "component.presence": ({service,input,caller}) => {
    if(caller.kind!=='user')throw new Error('组件在线状态需要宿主页');
    const value=input.context;
    if(!isObject(value)||typeof value.clientId!=='string'||!value.clientId||typeof value.visible!=='boolean'||typeof value.busy!=='boolean'||!Number.isFinite(value.lastActivity))throw new Error('无效组件在线状态');
    return service.components.report(text(input.componentId,'componentId'),value);
  },
  "component.list": ({ service }) => service.components.list(),
  'component.query': ({service,input}) => service.components.query(text(input.componentId,'componentId'),text(input.name,'name'),isObject(input.input)?input.input:{}).then(wireValue),
  "component.settings": async ({ service, input, caller }) => {
    if (caller.kind !== "user") throw new Error("组件设置需要用户操作");
    const patch: { enabled?: boolean; position?: { x: number; y: number; space?: "screen" | "canvas" } } =
      {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") throw new Error("enabled 无效");
      patch.enabled = input.enabled;
    }
    if (isObject(input.position)) {
      const pos = input.position as { x?: unknown; y?: unknown; space?: unknown };
      if (
        typeof pos.x !== "number" ||
        !Number.isFinite(pos.x) ||
        typeof pos.y !== "number" ||
        !Number.isFinite(pos.y)
      )
        throw new Error("position 无效");
      if (pos.space !== undefined && pos.space !== "screen" && pos.space !== "canvas") throw new Error("space 无效");
      patch.position = { x: pos.x, y: pos.y, ...(pos.space ? {space: pos.space} : {}) };
    }
    await service.components.settings(
      text(input.componentId, "componentId"),
      patch,
    );
    return { accepted: true };
  },
} satisfies DispatchHandlers;
