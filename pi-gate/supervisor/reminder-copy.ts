import { codeSpan } from "../render/text.ts";

import { type SupervisorConfig } from "../config-contract/supervisor-section.ts";
import { type SupervisorHit } from "./detection.ts";
import { type SupervisorAction } from "../config-contract/supervisor-section.ts";

/** The model-facing continuation, with a short anchor so it resumes rather than restarts. */
export function continuationText(config: SupervisorConfig, hit: SupervisorHit): string {
	const anchor = hit.evidence ? `\n\nThe message stopped here: ${codeSpan(hit.evidence)}` : "";
	return `${config.prompt}${anchor}`;
}

/** The human-facing notice; `notify` deliberately does not append a continuation. */
export function supervisorNotice(hit: SupervisorHit, action: SupervisorAction, continuationSent: boolean): string {
	const outcome = action === "remind" && continuationSent ? "asked the agent to continue" : "noticed";
	return `[gate] ${outcome} ${hit.label} (${hit.rules.join(", ")})`;
}
