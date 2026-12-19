// The Claude runtime as one module of fushid's static module map (src/daemon/modules.ts): the sessions'
// runtime and the small models, each with the same options fushid built them with by name before.
import type { RuntimeModule, SmallModelInput } from "../../core/runtime/module.ts";
import { judgeOptions, SdkJudgeModel } from "./judge-model.ts";
import { researchOptions, SdkResearchModel } from "./research-model.ts";
import { ROUTER_MODEL, routerOptions, SdkRouteModel, summaryModelOptions } from "./route-model.ts";
import { claudeRuntime } from "./session.ts";
import { SdkStickerModel, stickerModelOptions } from "./sticker-model.ts";
import { SdkWriterModel, writerOptions } from "./writer-model.ts";

const hostInput = (i: SmallModelInput) => ({
  secrets: i.secrets(),
  never: i.never,
  claudeConfigDir: i.configDir,
  onStderr: i.onStderr,
});

export const claudeModule: RuntimeModule = {
  name: "claude",
  sessions: () => claudeRuntime(),
  routeModel: (i) =>
    new SdkRouteModel({
      options: () => (i.use === "router" ? routerOptions(hostInput(i)) : summaryModelOptions(hostInput(i))),
      cwd: i.cwd,
      spare: i.spare,
      log: i.log,
    }),
  stickerModel: (i) => new SdkStickerModel({ options: () => stickerModelOptions(hostInput(i)), cwd: i.cwd }),
  judge: (i) => new SdkJudgeModel({ options: () => judgeOptions(hostInput(i)), cwd: i.cwd }),
  researchModel: (i) => new SdkResearchModel({ options: () => researchOptions(hostInput(i)), cwd: i.cwd }),
  writerModel: (i) => new SdkWriterModel({ options: () => writerOptions(hostInput(i)), cwd: i.cwd }),
  routerModel: ROUTER_MODEL,
};
