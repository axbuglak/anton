import { z } from "zod";

// Without the m flag `$` matches only at the very end, so a trailing newline fails these.
const RUN_ID_PATTERN = /^run_[A-Za-z0-9]{1,64}$/;
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9]{1,64}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]{1,64}$/;
const EXEC_ID_PATTERN = /^exec_[A-Za-z0-9]{1,64}$/;

export const runIdSchema = z.string().regex(RUN_ID_PATTERN);
export const conversationIdSchema = z.string().regex(CONVERSATION_ID_PATTERN);
export const messageIdSchema = z.string().regex(MESSAGE_ID_PATTERN);
export const execIdSchema = z.string().regex(EXEC_ID_PATTERN);
