/**
 * @module core/services/pipelines/dispatch-grant
 *
 * Pure facts about the grant vault checks before dispatching an external
 * package's production deploy. No IO, so the run page can use it too.
 */

import type { PipelineGrant } from "@devpad/schema";
import { EXTERNAL_DISPATCH_STAGE } from "./dispatch.js";
import { evaluate_grant_check } from "./grants-domain.js";

export const dispatch_scope = (target: { repo: string; workflow: string }): string =>
	`github:dispatch:${target.repo}/${target.workflow}`;

export const has_dispatch_grant = (grants: PipelineGrant[], target: { repo: string; workflow: string }): boolean =>
	evaluate_grant_check(grants, dispatch_scope(target), EXTERNAL_DISPATCH_STAGE).granted;
