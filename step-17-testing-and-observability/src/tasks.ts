// Step 14: Long-running work with MCP Tasks
// (io.modelcontextprotocol/tasks).
//
// Step 13 gave the sales report durable life on a Cloudflare
// Workflow, but the model had to poll our own get_report_status
// tool. Tasks is the standard MCP face for the same job: starting
// generate_sales_report returns a task handle at once, the client
// polls tasks/get, answers input_required through tasks/update,
// and cancels through tasks/cancel. The step 13 tools stay as the
// fallback for clients without Tasks support (Claude Free and
// ChatGPT may not load the beta extension; NOTES.md records that
// honestly instead of claiming they did).
//
// The task handle is the Workflow run id, and every tasks/get,
// tasks/update and tasks/cancel first reads the report row for the
// caller's own company. A guessed id from another company gets the
// identical not-found answer as a made-up one, and never probes
// the Workflow instance. Status mapping: running is working,
// waiting_confirmation and waiting_approval are input_required
// (the elicitation form states what is needed), published is
// completed with the saved report as the result, refused and
// failed are failed with the reason, cancelled is cancelled.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant-context";
import {
  ReportValidationError,
  type ReportService,
  type ReportStatus,
  type StartedReport,
} from "./reports";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const TASK_POLL_INTERVAL_MS = 3000;
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type TaskStatusName =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export function taskStatusOf(status: ReportStatus): TaskStatusName {
  switch (status.status) {
    case "waiting_confirmation":
    case "waiting_approval":
      return "input_required";
    case "published":
      return "completed";
    case "refused":
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "working";
  }
}

export function progressOf(status: ReportStatus): number {
  switch (status.status) {
    case "waiting_confirmation":
      return 5;
    case "running":
      return status.current_step.includes("computing") ? 60 : 30;
    case "waiting_approval":
      return 90;
    case "published":
      return 100;
    default:
      return 100;
  }
}

// The CreateTaskResult a task-capable client receives when the
// report starts: handle first, work already recorded in Neon, so
// an immediate tasks/get resolves.
export function createTaskResult(started: StartedReport) {
  return {
    resultType: "task" as const,
    task: {
      taskId: started.run_id,
      status: started.status === "waiting_confirmation" ? "input_required" : "working",
      statusMessage:
        started.status === "waiting_confirmation"
          ? `This report covers ${started.years} years. Confirm its size to continue.`
          : "Sales report is building in the background.",
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
      ttlMs: TASK_TTL_MS,
    },
  };
}

// The DetailedTask tasks/get returns: status and progress while it
// runs, the elicitation input request while it waits for a person,
// the finished report as result when completed, the reason as
// error when failed.
export function detailedTask(status: ReportStatus) {
  const taskStatus = taskStatusOf(status);
  const base = {
    task: {
      taskId: status.run_id,
      status: taskStatus,
      statusMessage: status.current_step,
      progress: progressOf(status),
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
      ttlMs: TASK_TTL_MS,
      ttl: TASK_TTL_MS,
      pollInterval: TASK_POLL_INTERVAL_MS,
      createdAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
    },
    taskId: status.run_id,
    status: taskStatus,
    statusMessage: status.current_step,
    progress: progressOf(status),
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
    ttlMs: TASK_TTL_MS,
    ttl: TASK_TTL_MS,
    pollInterval: TASK_POLL_INTERVAL_MS,
    createdAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
  };
  if (status.status === "waiting_confirmation") {
    return {
      ...base,
      inputRequests: {
        confirm_large_report: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message:
              `This sales report covers ${status.years} years ending ${status.year}. ` +
              "Confirm to run it, or decline to cancel it before it reads any sales.",
            requestedSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "boolean",
                  title: "Run this large report?",
                  description: "True runs the report. False cancels it.",
                },
              },
              required: ["confirm"],
            },
          },
        },
      },
    };
  }
  if (status.status === "waiting_approval") {
    return {
      ...base,
      inputRequests: {
        approve_report: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message:
              "The sales report is built. An admin must approve it before it is published. " +
              "Answering here does not publish it: an admin approves with approve_report, " +
              "and authority is re-checked right before publishing.",
            requestedSchema: {
              type: "object",
              properties: {
                acknowledge: {
                  type: "boolean",
                  title: "Waiting for admin approval",
                  description: "True acknowledges the report is waiting for an admin.",
                },
              },
              required: ["acknowledge"],
            },
          },
        },
      },
      result: { summary: status.summary },
    };
  }
  if (taskStatus === "completed") {
    return {
      ...base,
      result: {
        run_id: status.run_id,
        year: status.year,
        years: status.years,
        summary: status.summary,
      },
    };
  }
  if (taskStatus === "failed" || taskStatus === "cancelled") {
    return {
      ...base,
      error: {
        message:
          status.refusal_reason ?? status.error ?? `Report task ${taskStatus}.`,
      },
    };
  }
  return base;
}

const TaskGetParams = z.any();
const TaskUpdateParams = z.any();
const TaskCancelParams = z.any();
const TaskResult = z.any();

function confirmFromResponses(
  responses: Record<string, unknown> | undefined
): boolean | null {
  const raw = responses?.confirm_large_report;
  if (typeof raw === "boolean") return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.confirm === "boolean") return obj.confirm;
    const content = obj.content as Record<string, unknown> | undefined;
    if (content && typeof content.confirm === "boolean") return content.confirm;
    if (obj.action === "decline" || obj.action === "cancel") return false;
  }
  return null;
}

// Attach tasks/get, tasks/update and tasks/cancel to this
// request's server, bound to the verified tenant context. The SDK
// has no Tasks extension yet, so these are custom request
// handlers; the capability is declared under extensions so
// server/discover advertises io.modelcontextprotocol/tasks.
export function registerTasks(
  server: McpServer,
  ctx: TenantContext,
  reports: ReportService
): void {
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION]: {} },
  } as never);

  server.server.setRequestHandler(
    "tasks/get",
    { params: TaskGetParams, result: TaskResult },
    async (params: { taskId: string }) => {
      const status = await reports.getReportStatus(ctx, params.taskId);
      return detailedTask(status) as never;
    }
  );

  server.server.setRequestHandler(
    "tasks/update",
    { params: TaskUpdateParams, result: TaskResult },
    async (params: { taskId: string; inputResponses?: Record<string, unknown> }, sdkCtx: any) => {
      const status = await reports.getReportStatus(ctx, params.taskId);
      if (status.status === "waiting_confirmation") {
        const confirm = confirmFromResponses(params.inputResponses ?? sdkCtx?.mcpReq?.inputResponses ?? sdkCtx?.inputResponses);
        if (confirm === null) {
          throw new ReportValidationError(
            "This task is waiting for confirm_large_report with a boolean confirm answer. Nothing was changed."
          );
        }
        await reports.confirmReport(ctx, params.taskId, confirm);
      }
      // waiting_approval answers are acknowledgements only: an
      // admin still approves through approve_report, so a task
      // answer can never publish by itself.
      return {} as never;
    }
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: TaskCancelParams, result: TaskResult },
    async (params: { taskId: string }) => {
      await reports.cancelReport(ctx, params.taskId);
      return {} as never;
    }
  );
}
