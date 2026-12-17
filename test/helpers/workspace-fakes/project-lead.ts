/** Fake for F3/F4's project-lead seam: the future feature injects `ProjectLead`. */
export type ProjectLead = {
  proposeServices(input: { projectId: string; description: string; candidates: string[] }): Promise<string[]>;
  pinContract(input: { projectId: string; services: string[] }): Promise<{ path: string; additive: boolean }>;
  splitWork(input: { projectId: string; services: string[] }): Promise<Array<{ service: string; task: string }>>;
  onLandingFailure(input: { projectId: string; service: string; reason: string }): Promise<"hold" | "resume" | "abort">;
};

type Scripted<Input, Output> = Output | ((input: Input) => Output);

export type ProjectLeadScript = {
  proposeServices?: Scripted<{ projectId: string; description: string; candidates: string[] }, string[]>;
  pinContract?: Scripted<{ projectId: string; services: string[] }, { path: string; additive: boolean }>;
  splitWork?: Scripted<{ projectId: string; services: string[] }, Array<{ service: string; task: string }>>;
  onLandingFailure?: Scripted<{ projectId: string; service: string; reason: string }, "hold" | "resume" | "abort">;
};

export type ProjectLeadCall =
  | { method: "proposeServices"; args: { projectId: string; description: string; candidates: string[] } }
  | { method: "pinContract"; args: { projectId: string; services: string[] } }
  | { method: "splitWork"; args: { projectId: string; services: string[] } }
  | { method: "onLandingFailure"; args: { projectId: string; service: string; reason: string } };

export function createFakeProjectLead(script: ProjectLeadScript = {}): { lead: ProjectLead; calls: ProjectLeadCall[] } {
  const calls: ProjectLeadCall[] = [];

  function resolve<Input, Output>(method: keyof ProjectLeadScript, entry: Scripted<Input, Output> | undefined, input: Input): Output {
    if (entry === undefined) throw new Error(`project-lead fake: no scripted response for ${method}(${JSON.stringify(input)})`);
    return typeof entry === "function" ? (entry as (input: Input) => Output)(input) : entry;
  }

  const lead: ProjectLead = {
    async proposeServices(input) {
      calls.push({ method: "proposeServices", args: input });
      return resolve("proposeServices", script.proposeServices, input);
    },
    async pinContract(input) {
      calls.push({ method: "pinContract", args: input });
      return resolve("pinContract", script.pinContract, input);
    },
    async splitWork(input) {
      calls.push({ method: "splitWork", args: input });
      return resolve("splitWork", script.splitWork, input);
    },
    async onLandingFailure(input) {
      calls.push({ method: "onLandingFailure", args: input });
      return resolve("onLandingFailure", script.onLandingFailure, input);
    },
  };

  return { lead, calls };
}
