import { type TurnEndEvent } from "@earendil-works/pi-coding-agent";

/** The assistant message shape needed by the supervisor, kept separate from the permission gate. */
export type SupervisorMessage = Extract<TurnEndEvent["message"], { role: "assistant" }>;

export interface SupervisorMessageShape {
	text: string;
	thinking: string;
	hasThinking: boolean;
	hasToolCall: boolean;
}

/** Text blocks of a finished message, joined without inventing punctuation between blocks. */
export function assistantText(message: SupervisorMessage): string {
	const content = message.content;
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
	}
	return parts.join("\n");
}

/** Thinking blocks are kept separate: their presence is evidence for the thinking-only detector. */
export function assistantThinking(message: SupervisorMessage): string {
	const content = message.content;
	if (typeof content === "string") return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "thinking") parts.push(block.thinking);
	}
	return parts.join("\n");
}

export function assistantHasThinking(message: SupervisorMessage): boolean {
	return typeof message.content !== "string" && message.content.some((block) => block.type === "thinking");
}

export function assistantHasToolCall(message: SupervisorMessage): boolean {
	return typeof message.content !== "string" && message.content.some((block) => block.type === "toolCall");
}

/** Read all channels once so a tool call can never be mistaken for an unfinished visible answer. */
export function supervisorMessageShape(message: SupervisorMessage): SupervisorMessageShape {
	return {
		text: assistantText(message),
		thinking: assistantThinking(message),
		hasThinking: assistantHasThinking(message),
		hasToolCall: assistantHasToolCall(message),
	};
}
