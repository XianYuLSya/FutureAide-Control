import { claudeHomePool, readClaudeHomesState, resolveClaudeHome, selectClaudeHome } from './claude-homes.mjs';
import { isDescendant, boardPrompt, extractBoardMentions, resolveBoardMention, ownerDisplayName } from './board-routing.mjs';
import {
  ACTIVE, targetOf, isHeadlessCli, compactText, assertMemberPath, assertName,
  requireWritableTarget, safeError, uid, CODEX_CLEANUP_READ_RETRIES, terminalRound, now, readOnlyTarget,
  textMessage, effectiveTrustedCaller, pathKey, attributedChanges, publicResult, treeCoverage, publicTree,
  sumTwoUsages, bareReportId, terminalNotice, awaitingNoticeReceipt,
} from './scoped-projections.mjs';
import {
  referencesWorktree, otherProfilesReference, worktreeError, gitRoot, plainDirectoryPath,
  workspaceEvidence, withWorktreeLock, worktreeIdentity,
  assertWorktreeRemoved, commonDir, hasWorktreeEvidence, inspectWorktree, verifyRunDirectory, worktreePathKey,
} from './worktree-guard.mjs';
import { actualModelName, storedModelPin } from './model-selection.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm, mkdir, rename, cp, stat, realpath } from 'node:fs/promises';
import { isCodexTransientTimeout } from './agent-backend.mjs';
import { activeManagedRequestId, exitBindingVersion, exitTopologyVersion, submissionNoticeId } from './roster-store.mjs';
import { callingThread } from './calling-context.mjs';
import { killProcessCage } from './process-cage.mjs';
import { batchKick } from './batch-kick.mjs';
import { authorizeManagedTool, memberIndex, resolveMemberSelector, restrictManagedBoard, upwardBoardError, verifyManagedCaller } from './managed-cli-policy.mjs';
import { CURRENT_SURFACE, LEGACY_SURFACE, priorities } from './tool-contract.mjs';
import { expectedMemberTurn } from './scoped-context.mjs';

function teamTopology(store, { openOnly = true } = {}) {
  const index = memberIndex(store, { openOnly });
  const ancestry = member => {
    const chain = [], seen = new Set();
    let root = member;
    for (let current = member; current && !seen.has(current.agentId); current = index.get(current.parentAgentId)) {
      seen.add(current.agentId);
      chain.push(current);
      root = index.get(current.parentAgentId) ?? current;
    }
    return { chain, root };
  };
  return { ...index, ancestry, root: member => ancestry(member).root.ownerId,
    path: member => ancestry(member).chain.reverse().map(rec => rec.name).join('/') };
}

const exitIdentity = record => ({ agentId: record.agentId, ownerId: record.ownerId,
  sessionId: record.sessionId, taskId: record.task?.taskId ?? null });

const sameExitIdentity = (identity, record) => record?.agentId === identity.agentId
  && record.ownerId === identity.ownerId && record.sessionId === identity.sessionId
  && (record.task?.taskId ?? null) === identity.taskId;

export function createScopedTeam({
  store, config, canAccessMember, owesWork, queryContext, resolveTeamRootOwnerId, named,
  managedPath, observeOwn, mergeScopedWorktree, forgetBackend, wakeWaiters, keepChildSnapshot,
  rootOwnerIdForRecord, checkHost, baselineWrites, removeScopedDirectory, agentDirectory, deferRetry,
  invalidateRelease, beginTask, negotiateTree, backendFor, sendDispatch, targetCallerExtraForOwner,
  announceWork, callCreate, ensureWorker, context, ensureMonitor, buildWakeCmd,
  workspaceDiff, resolveManagedCliRoute, cliConfigForRecord, prepare, callCancel, callSend,
  callManageTeam, callPoll, resolveRequestedPin, removeMemberFolder = async () => false,
  resolveMember, memberChain, recheckMember,
}) {
  const isActiveSameParentSibling = (actor, member) => Boolean(
    actor && !actor.closed && member && !member.closed && typeof member.closedAt !== 'string'
    && member.agentId !== actor.agentId
    && rootOwnerIdForRecord(member) === rootOwnerIdForRecord(actor)
    && (member.parentAgentId ?? null) === (actor.parentAgentId ?? null),
  );
  const canRouteMember = (actor, member, { urgent = false } = {}) => !actor
    || isDescendant(store, member, actor.agentId)
    || (!urgent && isActiveSameParentSibling(actor, member));

  /**
   * Close one name and everything created beneath it. Children go first: a child that
   * cannot be cleaned keeps the parent in cleanup_failed (still listed, still retryable)
   * instead of vanishing from the roster while its session survives. A child already in
   * cleanup_failed is retried too — closed is not the same as cleaned.
   */
  const worktreeOptions = (record, closing) => ({ workspace: config.workspace, shared: tree =>
    store.listWorktreeReferences().some(other => other.agentId !== record.agentId && !closing?.has(other.agentId) && referencesWorktree(other, tree))
    || otherProfilesReference(tree, { stateDirectory: config.stateDirectory, rosterPath: store.location }) });

  function mergeTarget(owner, extra, initial) {
    const current = store.get(initial.agentId);
    if (!canAccessMember(owner, extra, current) || current.ownerId !== initial.ownerId
        || current.parentAgentId !== initial.parentAgentId || current.sessionId !== initial.sessionId
        || current.worktreePath !== initial.worktreePath || current.task?.taskId !== initial.task?.taskId) {
      throw worktreeError("worktree-binding-changed", "The roster or worktree binding changed while waiting.");
    }
    requireMergeReady(current);
    return current;
  }

  function requireMergeReady(record) {
    const task = record.task;
    const taskSettled = !task || ["completed", "failed", "cancelled"].includes(task.state);
    const questions = store.openQuestions(record);
    if (record.cleanupRosterTicket || (record.closed && !record.worktreeMerge?.worktreeRemoved)
        || (!record.worktreeMerge?.worktreeRemoved && !["idle", "completed", "failed", "cancelled"].includes(record.state))
        || !taskSettled || task?.preemption || record.observation?.running || (task?.cancelRequested && !task.cancelTreeSettled)
        || (task?.dispatches ?? []).some(item => item.accepted !== true && !["completed", "failed", "cancelled", "blocked"].includes(item.state))
        || owesWork(record) || store.submissionDebt(record.agentId, task?.taskId) > 0
        || questions.unanswered || questions.undelivered) {
      throw worktreeError("agent-running", "The subagent still has an active turn or unresolved work.");
    }
    if (!record.worktreePath) throw worktreeError("worktree-not-found", "This subagent has no isolated worktree to merge.");
  }

  async function verifyMergeReadiness(record, { deferFailedTree = false } = {}) {
    const refreshRunning = record.observation?.running === true && !record.closed
      && ['idle', 'completed', 'failed', 'cancelled'].includes(record.state)
      && (!record.task || ['completed', 'failed', 'cancelled'].includes(record.task.state));
    if (!refreshRunning) requireMergeReady(record);
    const confirmFailedTree = !deferFailedTree && !record.worktreeMerge && ['failed', 'cancelled'].includes(record.state);
    if (!refreshRunning && !confirmFailedTree) return;

    const stopped = await observeOwn({ ...record }).catch(() => undefined);
    if (stopped?.running !== false || stopped.tree?.settled !== true || stopped.tree.running === true) {
      throw worktreeError('agent-running', 'The stopped state could not be confirmed.');
    }
    if (refreshRunning) {
      requireMergeReady({ ...record, observation: stopped });
      return stopped;
    }
  }

  function closedMemberStub(record, rootOwnerId, agentPath) {
    const target = targetOf(record);
    const native = isHeadlessCli(target) ? store.backendState(record.agentId) : undefined;
    const resumeSessionId = target === 'codex-cli' ? native?.threadId ?? null
      : native?.started ? (target === 'agy-cli' ? native.conversationId : native.sessionId) ?? null : null;
    return {
      agentId: record.agentId, rootOwnerId, ownerId: record.ownerId, name: record.name,
      agentPath,
      parentAgentId: record.parentAgentId ?? null, target,
      workspace: record.callerWorkspace ?? record.rootWorkspace ?? record.workspace ?? null,
      resumeSessionId, model: actualModelName(record.model) ?? actualModelName(record.modelPin) ?? null,
      modelPin: storedModelPin(record),
      lastTaskSummary: record.task?.message ? compactText(record.task.message, 120) : null,
    };
  }

  async function checkWorkdirBinding(record, owner, { archived = false } = {}) {
    const binding = record.workdirBinding;
    if (!binding) return;
    const changed = () => worktreeError('worktree-binding-changed', 'The original workdir, parent, or worktree changed.');
    const parent = binding.parentAgentId && store.get(binding.parentAgentId);
    if ((record.parentAgentId ?? null) !== binding.parentAgentId
        || (binding.parentAgentId && (!parent || parent.closed))) throw changed();
    const authority = binding.parentAgentId ? parent.workspace
      : record.ownerId === owner.ownerId ? owner.workspace ?? config.workspace : store.owner(record.ownerId)?.workspace;
    await verifyRunDirectory(binding, authority, parent);
    if (!record.worktreePath) return;
    if (!binding.checkout || record.repoRoot !== binding.checkout.anchor || record.callerWorkspace !== binding.source
        || record.worktreeBaseHead !== binding.base
        || (!archived && pathKey(record.workspace) !== pathKey(path.join(record.worktreePath, binding.subdir)))) throw changed();
    if (archived && !(await worktreeIdentity(record, config)).missing) throw changed();
  }

  function mergeCallerWorkspace(record) {
    return record.callerWorkspace ?? record.rootWorkspace ?? record.repoRoot ?? config.workspace;
  }

  async function checkMergeWorkspace(record, owner) {
    if (record.workdirBinding) return checkWorkdirBinding(record, owner);
    const callerWorkspace = mergeCallerWorkspace(record);
    if (record.parentAgentId) {
      const parent = store.get(record.parentAgentId);
      if (parent?.closed || !parent?.workspace || pathKey(parent.workspace) !== pathKey(callerWorkspace)) {
        throw worktreeError('worktree-binding-changed', 'The original merge parent or caller directory changed.');
      }
    }
    const resolved = path.isAbsolute(callerWorkspace ?? '') && await realpath(callerWorkspace).catch(() => null);
    if (!resolved || pathKey(resolved) !== pathKey(callerWorkspace)
        || !(await stat(resolved).catch(() => null))?.isDirectory()) {
      throw worktreeError('worktree-record-close-failed', 'The original caller directory is unavailable.');
    }
  }

  function requiresMergeClosure(record, originalKey) {
    const closeRequired = record.lifetime === 'once';
    if (closeRequired && (!originalKey || store.childrenOf(record.agentId).length
        || !path.isAbsolute(record.callerWorkspace ?? record.rootWorkspace ?? ''))) {
      throw worktreeError('worktree-record-close-failed', 'The original task, caller directory or child closure is unproven.');
    }
    return closeRequired;
  }

  async function selectPendingMerge(owner, candidates, discard) {
    const choices = [];
    for (const record of candidates) {
      const requestId = record.task?.requestId;
      if (!record.worktreePath || readOnlyTarget(record) || !requestId) continue;
      const key = store.taskKeyForRequest(record.ownerId, requestId, record.agentId);
      const mapping = key && store.resolveTaskKey(record.ownerId, key, { readOnly: true });
      const parentChain = memberChain(record);
      if (!parentChain || !mapping?.taskId || mapping.taskId !== record.task.taskId || mapping.agentId !== record.agentId) continue;
      try {
        await verifyMergeReadiness(record);
        if (!discard) {
          requiresMergeClosure(record, key);
          await checkMergeWorkspace(record, owner);
        }
        if (!record.worktreeMerge && (await worktreeIdentity(record, worktreeOptions(record))).missing) continue;
      } catch (error) {
        if (error.code === 'agent-running' || error.code === 'git-unavailable' || error.code?.startsWith?.('worktree-')) continue;
        throw error;
      }
      choices.push({ record, mapping, parentChain });
    }
    if (choices.length > 1) {
      throw Object.assign(worktreeError('node-ambiguous', 'Pass the original task key to select a worktree.'),
        { paths: choices.map(({ record }) => managedPath(record)) });
    }
    if (!choices.length) throw worktreeError('worktree-not-found', 'No pending worktree matches this member.');
    return choices[0];
  }

  async function mergeMember({ target, name, task_key, taskKey, surface, discard }, extra) {
    const modern = surface === 'v2.5';
    const current = extra?.contract === '2.6';
    if (!current && (typeof target !== 'string' || !target.trim() || (modern && typeof taskKey !== 'string'))) {
      throw worktreeError('invalid-arguments', 'A merge requires a member path and its original task key.');
    }
    const wanted = !current && (modern ? assertMemberPath : assertName)(target.trim());
    const owner = await queryContext(extra);
    const root = resolveTeamRootOwnerId(owner, extra);
    const missing = () => worktreeError('worktree-binding-changed', 'The merge key does not match this member and completed task.');
    let selected;
    if (current) {
      try {
        selected = resolveMember(owner, { target, name, task_key, taskKey }, extra,
          { mergeReceipt: true, collectLive: true });
      } catch (error) {
        if (error.code !== 'agent-not-found') throw error;
        throw worktreeError('worktree-not-found', 'No pending worktree matches this member.');
      }
      if (selected.candidates) selected = await selectPendingMerge(owner, selected.candidates, discard);
      if (selected.mapping && !selected.archived
          && selected.mapping.taskId !== selected.record.task?.taskId) {
        throw worktreeError('round-finished', 'The task key does not address the current round.');
      }
      taskKey = selected.mapping?.taskKey;
    }
    const mapping = selected?.mapping ?? (taskKey && store.resolveTaskKeyAnyOwner(taskKey, { readOnly: true }));
    const archived = taskKey && store.mergeReceipt(taskKey);
    if (archived) {
      if (!canAccessMember(owner, extra, archived.stub)
          || (!current && ![archived.stub.name, archived.stub.agentPath, archived.stub.agentId].includes(wanted))) throw missing();
      await checkWorkdirBinding(archived.stub, owner, { archived: true });
      return archived.receipt;
    }
    const initial = selected?.record ?? named(owner, wanted, extra, { extended: modern });
    const originalRequest = initial.task?.requestId;
    const originalKey = taskKey ?? (originalRequest && store.taskKeyForRequest(initial.ownerId, originalRequest, initial.agentId));
    const callerWorkspace = mergeCallerWorkspace(initial);
    const checkBinding = resolve => {
      const record = store.get(initial.agentId);
      if (!canAccessMember(owner, extra, record) || record.ownerId !== initial.ownerId
          || record.parentAgentId !== initial.parentAgentId || record.sessionId !== initial.sessionId
          || record.worktreePath !== initial.worktreePath || record.callerWorkspace !== initial.callerWorkspace
          || record.repoRoot !== initial.repoRoot || record.rootWorkspace !== initial.rootWorkspace
          || (initial.workdirBinding && (record.workspace !== initial.workspace
            || record.worktreeBaseHead !== initial.worktreeBaseHead
            || JSON.stringify(record.workdirBinding) !== JSON.stringify(initial.workdirBinding)))
          || record.task?.taskId !== initial.task?.taskId
          || (current && (!selected.parentChain || memberChain(record) !== selected.parentChain
            || !store.stillCurrentTurn(initial)))) throw missing();
      if (!discard && record.parentAgentId && !record.workdirBinding) {
        const parent = store.get(record.parentAgentId);
        if (parent?.closed || !parent?.workspace || pathKey(parent.workspace) !== pathKey(callerWorkspace)) throw missing();
      }
      const key = !resolve && mapping ? mapping : store.resolveTaskKeyAnyOwner(originalKey, { readOnly: true });
      if (!key || key.agentId !== record.agentId || key.taskId !== record.task?.taskId
          || key.requestId !== record.task?.requestId) throw missing();
      if (!current && !taskKey && (store.nameHasPriorGeneration(record) || store.listAgentStubs(root, { readOnly: true })
        .some(stub => stub.agentId !== record.agentId && stub.agentPath === managedPath(record)))) {
        throw missing();
      }
      return record;
    };
    checkBinding(false);
    const checkCallerWorkspace = () => checkMergeWorkspace(initial, owner);
    if (!discard) await checkCallerWorkspace();
    return store.locked(initial.agentId, async () => {
      if (current) await queryContext(extra);
      if (!discard) await checkCallerWorkspace();
      const checked = requireWritableTarget(checkBinding(true));
      const refreshed = await verifyMergeReadiness(checked, { deferFailedTree: discard });
      let record = checkBinding(true);
      if (record.state !== checked.state || record.task?.state !== checked.task?.state
          || record.observation?.running !== checked.observation?.running) throw missing();
      if (refreshed) {
        const updated = { ...record, observation: refreshed };
        requireMergeReady(updated);
        if (!store.save(updated, { expectedTurn: record })) throw missing();
      }
      record = mergeTarget(owner, extra, initial);
      const recheck = () => {
        checkBinding(true);
        return mergeTarget(owner, extra, initial);
      };
      if (discard) return discardMemberWorktree(record, recheck, callerWorkspace);
      let diskMerge = mergeScopedWorktree;
      if (!diskMerge) {
        try { ({ mergeScopedWorktree: diskMerge } = await import('./scoped-worktree.mjs')); }
        catch (error) {
          if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        }
      }
      if (!diskMerge) throw worktreeError('worktree-merge-unavailable', 'The isolated merge implementation is unavailable.');
      const closeRequired = requiresMergeClosure(record, originalKey);
      const journal = next => {
        const current = recheck();
        if (JSON.stringify(current) !== JSON.stringify(record)) throw missing();
        const updated = { ...current, worktreeMerge: next };
        if (next.worktreeRemoved) delete updated.worktreeArtifacts;
        if (!store.save(updated, { expectedTurn: current })) throw missing();
        record = store.get(record.agentId);
      };
      const atomicClose = async ({ phase, receipt }) => {
        await checkCallerWorkspace();
        const current = recheck();
        if (!phase?.worktreeRemoved || !current.worktreeMerge?.worktreeRemoved) {
          throw worktreeError('worktree-record-close-failed', 'The tree removal is unproven.');
        }
        const stub = closedMemberStub(current, root, managedPath(current));
        if (current.workdirBinding) {
          Object.assign(stub, { workdirBinding: current.workdirBinding, callerWorkspace: current.callerWorkspace,
            repoRoot: current.repoRoot, worktreePath: current.worktreePath, worktreeBaseHead: current.worktreeBaseHead });
        }
        const native = store.backendState(current.agentId);
        if (stub.resumeSessionId && (native?.started !== true || native.sessionResumable === false
            || (native.sessionCwd && pathKey(native.sessionCwd) !== pathKey(stub.workspace)))) {
          stub.resumeSessionId = null;
        }
        let result;
        if (closeRequired) {
          result = store.closeMergedOnce(current, { taskKey: originalKey, stub, receipt,
            authorize: fresh => canAccessMember(owner, extra, fresh) });
        } else {
          result = store.restoreMergedMember(current, { taskKey: originalKey, receipt, stub });
        }
        forgetBackend(current);
        wakeWaiters();
        return result;
      };
      return diskMerge({ record, target: callerWorkspace,
        options: worktreeOptions(record), closeRequired, journal, signal: extra?.signal, recheck: async () => {
          await checkCallerWorkspace();
          return recheck();
        }, atomicClose });
    });
  }

  async function confirmDiscardableMerge(record, root) {
    const pending = record.worktreeMerge;
    if (!pending || pending.worktreeRemoved) return;
    if (pending.isolation && pending.applied && pending.after
        && await workspaceEvidence(pending.target, pending.files) === pending.after) return;
    if (!['applying', 'discarded'].includes(pending.stage) || pending.applied || !pending.before
        || await workspaceEvidence(pending.target ?? root, pending.files) !== pending.before) {
      throw worktreeError("worktree-retained", "The pending merge may have changed its destination. The worktree was retained.");
    }
  }

  function saveRemovalJournal(record, next) {
    const current = store.get(record.agentId);
    if (JSON.stringify(current) !== JSON.stringify(record)) {
      throw worktreeError('worktree-binding-changed', 'The roster changed during worktree removal.');
    }
    const update = { ...record, worktreeMerge: next };
    if (!store.save(update, { expectedTurn: current })) {
      throw worktreeError('worktree-binding-changed', 'The roster rejected the worktree removal stage.');
    }
    Object.assign(record, store.get(record.agentId));
  }

  async function discardMemberWorktree(initial, recheck, destination) {
    const summary = (record, phase, error) => ({ action: "merge", name: record.name, ok: !error,
      summary: error
        ? (error.message ?? `合入 ${record.name} 未完成（阶段：${phase?.stage ?? "applying"}）`)
        : phase?.discarded ? `已弃置 ${record.name} 的改动并移除 worktree`
          : `已合入 ${record.name} 的 ${phase?.files?.length ?? 0} 个改动文件并移除 worktree`,
      applied: phase?.applied === true, worktreeRemoved: phase?.worktreeRemoved === true,
      recordClosed: phase?.recordClosed === true, recordCloseRequired: phase?.closeRequired === true,
      mergedFiles: phase?.discarded ? [] : phase?.files ?? [], stage: phase?.stage ?? "applying",
      ...(phase?.discarded ? { discarded: true } : {}),
      ...(error ? { error: safeError(error), recoveryPath: phase?.isolation?.tree ?? record.worktreePath } : {}) });
    let record = initial;
    let phase = record.worktreeMerge;
    let stage = phase?.worktreeRemoved ? "recordClosed" : phase?.applied ? "worktreeRemoved" : "applying";
    try {
      const anchor = await gitRoot(record.repoRoot ?? record.rootWorkspace ?? config.workspace);
      const root = await gitRoot(destination);
      await withWorktreeLock(anchor, async () => {
        record = recheck();
        if (['failed', 'cancelled'].includes(record.state) && !record.worktreeMerge) {
          await verifyMergeReadiness(record);
          record = recheck();
        }
        phase = record.worktreeMerge;
        const options = worktreeOptions(record);
        const journal = async next => {
          saveRemovalJournal(record, next);
          phase = next;
        };
        if (phase?.target && pathKey(phase.target) !== pathKey(root)) {
          throw worktreeError('worktree-retained', 'The pending merge has a different destination.');
        }
        if (!phase?.applied && !phase?.discarded && !phase?.worktreeRemoved) {
          const identity = await worktreeIdentity(record, { ...options, requireIdentity: true });
          const evidence = phase && await workspaceEvidence(root, phase.files);
          if (phase && evidence === phase.after && evidence !== phase.before) {
            await journal({ ...phase, stage: 'applied', applied: true });
          } else {
            if (phase) await confirmDiscardableMerge(record, root);
            await journal({ ...(phase ?? { key: uid('merge'), path: identity.worktreePath, files: [],
              before: await workspaceEvidence(root, []), closeRequired: record.lifetime === 'once' }),
              stage: 'discarded', discarded: true });
          }
        }
        stage = 'worktreeRemoved';
        if (phase.isolation) {
          const { discardIsolatedWorktree } = await import('./scoped-worktree.mjs');
          await discardIsolatedWorktree({ record, root: anchor, options, journal, recheck });
        } else if (!phase.worktreeRemoved) {
          if (phase.discarded && await workspaceEvidence(root, phase.files) !== phase.before) {
            throw worktreeError('worktree-apply-unknown', 'The destination changed before the discard.');
          }
          const { removeVerifiedWorktree } = await import('./scoped-worktree.mjs');
          await removeVerifiedWorktree(record, options, { force: true, recheck });
          await journal({ ...phase, stage: "worktreeRemoved", worktreeRemoved: true });
        }
      });
      await assertWorktreeRemoved(anchor, phase);
      stage = "recordClosed";
      if (phase.closeRequired) {
        const result = await clearRecord(record, { autoClaimed: true });
        if (!result.deleted) throw worktreeError(result.error?.code ?? "worktree-record-close-failed",
          result.error?.message ?? "The worktree is removed, but the roster record could not be closed.");
        phase = { ...phase, stage: "recordClosed", recordClosed: true };
      } else {
        const update = { ...record, workspace: record.callerWorkspace ?? record.rootWorkspace, workspaceMode: "inherit" };
        delete update.worktreePath;
        delete update.worktreeBaseHead;
        delete update.worktreeRegistration;
        delete update.worktreeArtifacts;
        delete update.unmergedWorktree;
        delete update.worktreeMerge;
        if (!store.save(update, { expectedTurn: record })) throw worktreeError("worktree-record-close-failed", "The roster workspace could not be restored.");
        phase = { ...phase, stage: "complete" };
      }
      forgetBackend(record);
      wakeWaiters();
      return summary(record, phase);
    } catch (error) {
      if (!phase && (error?.code === "worktree-merge-conflict" || error?.code === "worktree-busy")) throw error;
      return summary(record, { ...phase, stage: phase?.isolation ? phase.stage : stage }, error);
    }
  }

  async function cleanupProof(record, { discardWorktree = false } = {}) {
    const current = store.get(record.agentId);
    if (!current) return { verified: [], error: { code: "agent-not-found" } };
    const verified = [current, ...store.descendantsOf([record.agentId])];
    const closing = new Set(verified.map(member => member.agentId));
    for (const member of verified) {
      if (!hasWorktreeEvidence(member)) continue;
      const options = { ...worktreeOptions(member, closing), requireIdentity: true, legacyAbsent: discardWorktree };
      try {
        if (discardWorktree) {
          const identity = await worktreeIdentity(member, options);
          await confirmDiscardableMerge(member, identity.root);
          continue;
        }
        if ((await inspectWorktree(member, options)).state === "clean") continue;
      } catch { /* keep the roster and its worktree pointer */ }
      return { verified, error: { code: "worktree-retained", message: `Resolve the worktree for “${member.name}” before removing this roster tree.` } };
    }
    if (!store.cleanupTreeMatches(record, verified)) return { verified, error: { code: "cleanup-tree-changed" } };
    return { verified };
  }

  async function removeOwnedWorktree(record, { force = false, recheck, signal, beforeRemove } = {}) {
    const options = { ...worktreeOptions(record), legacyAbsent: force };
    const anchor = record.repoRoot ?? record.rootWorkspace ?? config.workspace;
    const check = () => {
      signal?.throwIfAborted();
      return recheck?.();
    };
    return withWorktreeLock(anchor, async () => {
      const { discardIsolatedWorktree, removeVerifiedWorktree } = await import('./scoped-worktree.mjs');
      signal?.throwIfAborted();
      if (force) {
        const root = await gitRoot(anchor);
        await confirmDiscardableMerge(record, root);
        signal?.throwIfAborted();
        await beforeRemove?.();
        if (record.worktreeMerge?.isolation) {
          const unchanged = async () => (await check())
            ?? JSON.stringify(store.get(record.agentId)) === JSON.stringify(record);
          return discardIsolatedWorktree({ record, root, options, recheck: unchanged,
            journal: next => saveRemovalJournal(record, next) });
        }
      } else if (beforeRemove) {
        await beforeRemove();
      }
      return removeVerifiedWorktree(record, options, { force, recheck: check });
    }, { signal });
  }

  function sameCleanupTarget(record, current) {
    return Boolean(current && !current.cleanupRosterTicket && current.parentAgentId === record.parentAgentId
      && store.stillCurrentTurn(record) && (!record.nativeDestroyed || current.nativeDestroyed));
  }

  async function destroyWithReceipt(record, backend) {
    const changed = () => worktreeError('cleanup-tree-changed', 'The cleanup target changed.');
    if (!store.compareAndSetCleanupIntent(record, 'ready', 'sending')) throw changed();
    let result;
    try {
      result = await backend.destroy();
      if (result?.destroyed !== true) {
        throw Object.assign(new Error(result?.message ?? `${backend.labels?.host ?? targetOf(record)} has not confirmed complete session cleanup.`),
          { cleanupNotSent: result?.notSent === true, cleanupRefused: result?.destroyed === false, uncertain: result?.uncertain });
      }
    } catch (error) {
      const retry = error.uncertain !== true && (error.cleanupNotSent === true || error.notSent === true || error.cleanupRefused === true);
      if (!store.compareAndSetCleanupIntent(record, 'sending', retry ? 'ready' : 'unknown')) throw changed();
      throw error;
    }
    if (!store.compareAndSetCleanupIntent(record, 'sending', 'sending', {
      nativeDestroyed: true, nativeSessionRetained: result.nativeSessionRetained,
    })) throw changed();
  }

  async function clearRecord(record, { autoClaimed = false, autoRetry = false, fromParent = false, discardWorktree = record.discardWorktree === true } = {}) {
    requireWritableTarget(record);
    const singlePending = () => ({ name: record.name, state: record.state, deleted: false,
      error: { code: 'cleanup-single-operation-pending' } });
    if (record.cleanupSingleOnly) return singlePending();
    const automatic = autoClaimed || autoRetry;
    const proof = await cleanupProof(record, { discardWorktree });
    if (proof.error) return { name: record.name, deleted: false, state: record.state, error: proof.error };
    if (!store.stillCurrentTurn(record) || record.parentAgentId !== proof.verified[0].parentAgentId) {
      return { name: record.name, deleted: false, error: { code: 'cleanup-tree-changed' } };
    }
    record = proof.verified[0];
    if (record.cleanupSingleOnly) return singlePending();
    if (!record.nativeDestroyed && record.cleanupDestroyIntent !== 'ready') {
      if (['sending', 'unknown'].includes(record.cleanupDestroyIntent)) {
        return { name: record.name, deleted: false, state: record.state, error: { code: 'native-outcome-unconfirmed' } };
      }
      const provenPreflight = record.cleanupReadRetries > 0 && record.retryAttempts === record.cleanupReadRetries;
      const authorized = (fromParent && record.closed) || (record.autoCleanupClosed && provenPreflight)
        || (autoClaimed && record.worktreeMerge?.worktreeRemoved && record.worktreeMerge?.closeRequired);
      if (!authorized || !store.compareAndSetCleanupIntent(record, null, 'ready')) {
        return { name: record.name, deleted: false, state: record.state, error: { code: 'cleanup-authorization-missing' } };
      }
    }
    if (!record.closed || record.state !== 'cleaning' || (automatic && !record.autoCleanupClosed)) {
      record.state = 'cleaning'; record.closed = true;
      if (automatic) record.autoCleanupClosed = true;
      if (!store.save(record)) return { name: record.name, deleted: false, error: { code: 'cleanup-tree-changed' } };
    }
    let checkingHost = false;
    try {
      for (const child of store.childrenOf(record.agentId)) {
        const current = store.get(child.agentId);
        if (!current || current.agentId === record.agentId) continue;
        const verdict = await store.locked(current.agentId, async () => {
          const fresh = store.get(current.agentId);
          return fresh ? clearRecord(fresh, { autoRetry: autoClaimed || autoRetry, fromParent: true, discardWorktree }) : { deleted: true };
        }, { waitMs: 0 });
        if (verdict?.deleted !== true) {
          throw Object.assign(new Error(`The managed subagent “${current.name}” could not be cleaned; this name stays listed so cleanup can be retried.`),
            { code: verdict?.queued ? 'agent-busy' : 'child-cleanup-failed', child: current.name, childError: verdict?.error });
        }
      }
      if (record.lifetime === 'once' && record.parentAgentId) await keepChildSnapshot(record);
      const agentPathBeforeRemove = managedPath(record);
      const rootOwnerBeforeRemove = rootOwnerIdForRecord(record);
      if (!record.nativeDestroyed) {
        checkingHost = true;
        const backend = await checkHost(record);
        checkingHost = false;
        await destroyWithReceipt(record, backend);
      }
      if (!sameCleanupTarget(record, store.get(record.agentId))) throw worktreeError('cleanup-tree-changed', 'The cleanup target changed.');
      if (record.worktreePath) await removeOwnedWorktree(record, { force: discardWorktree });
      const pendingBaseline = record.task?.taskId ? baselineWrites.get(record.task.taskId) : undefined;
      if (pendingBaseline) await pendingBaseline;
      await removeScopedDirectory(agentDirectory(record));
      if (record.lifetime === 'once' && (autoClaimed || autoRetry)) {
        store.saveAgentStub(closedMemberStub(record, rootOwnerBeforeRemove, agentPathBeforeRemove));
      } else {
        store.deleteAgentStub?.(record.agentId);
      }
      if (store.remove(record, { deliveredReceipt: autoClaimed || autoRetry, recheck: current => sameCleanupTarget(record, current) }) === false) {
        throw worktreeError('cleanup-tree-changed', 'The cleanup target changed.');
      }
      await removeMemberFolder(record);
      forgetBackend(record);
      return { name: record.name, deleted: true, sessionDataRemoved: !record.nativeSessionRetained,
        ...(record.nativeSessionRetained !== undefined ? { nativeSessionRetained: record.nativeSessionRetained } : {}) };
    } catch (error) {
      const current = store.get(record.agentId);
      if (!current || current.cleanupRosterTicket || !store.stillCurrentTurn(record)
          || current.parentAgentId !== record.parentAgentId || error.code === 'cleanup-tree-changed') {
        return { name: record.name, deleted: false, error: { code: 'cleanup-tree-changed' } };
      }
      const retries = current.cleanupReadRetries ?? 0;
      const retryBeforeDelete = automatic && targetOf(record) === 'codex-desktop'
        && error.uncertain !== true && error.terminal !== true && isCodexTransientTimeout(error)
        && (checkingHost || error.cleanupNotSent === true) && retries < CODEX_CLEANUP_READ_RETRIES;
      // An uncertain destroy is a write whose outcome is unknown, not a failed cleanup:
      // the host may already be finishing it. A busy or queued child makes the parent
      // wait the same way. Neither is reported as an error, or a queued cleanup would
      // be listed as failed.
      if (current && (retryBeforeDelete || error.uncertain === true || error.code === 'agent-busy')) {
        if (retryBeforeDelete) current.cleanupReadRetries = retries + 1;
        current.state = 'cleaning'; current.closed = true; current.error = safeError(error); deferRetry(current); store.save(current);
        return { name: record.name, deleted: false, queued: true, state: 'cleaning' };
      }
      if (current) { current.state = 'cleanup_failed'; current.closed = true; current.error = safeError(error); store.save(current); }
      return { name: record.name, deleted: false, state: 'cleanup_failed', error: safeError(error) };
    }
  }

  function permissionDenied() {
    return Object.assign(new Error("This operation is outside the caller’s managed authority."), { code: "permission-denied" });
  }

  function boardActor(route, rootOwnerId) {
    const actor = store.get(route.authorAgentId);
    if (!actor || actor.closed || rootOwnerIdForRecord(actor) !== rootOwnerId
        || !route.authorTaskId || !route.authorRequestId || actor.task?.taskId !== route.authorTaskId
        || activeManagedRequestId(actor.task) !== route.authorRequestId
        || actor.task?.reports?.some(report => report.final) || store.hasFinalNotice(actor.agentId, actor.task.taskId)
        || actor.worktreeMerge || readOnlyTarget(actor)
        || actor.task?.cancelRequested || terminalRound(actor) || !["running", "awaiting_input", "awaiting_report"].includes(actor.state)) return undefined;
    return actor;
  }

  function isBoardAuthority(route, rootOwnerId) {
    return !route.authorAgentId || Boolean(boardActor(route, rootOwnerId));
  }

  const boardDispatchFailures = new Set(['failed', 'blocked', 'cancelled', 'unknown']);

  function finalizeBoardDispatch(record, route, dispatch, action) {
    if (route.direct) return false;
    if (dispatch.accepted) {
      store.finishBoardRoute(route, { action: route.revived ? "revived" : action,
        ...(route.revived ? { resumedSession: route.resumedSession === true } : {}) }, { taskId: record.task.taskId });
    } else if (boardDispatchFailures.has(dispatch.state)) {
      store.finishBoardRoute(route, { action: "failed", error: dispatch.error ?? { code: "board-delivery-unconfirmed" } });
    } else return false;
    return true;
  }

  const staleRoute = { action: 'failed', error: { code: 'board-route-stale' } };

  async function routeBoardLocked(record, route, { checkOnly = false } = {}) {
    const task = record.task;
    const migration = task?.preemption;
    // The wake commits its new task before the first dispatch is persisted.
    const startedByRoute = task?.boardOnly === true && task.requestId === route.requestId;
    const prior = task?.dispatches?.find(dispatch => dispatch.requestId === route.requestId);
    const hasReceipt = prior && (prior.accepted === true || boardDispatchFailures.has(prior.state));
    if (!route.direct && (record.closed || record.state === 'cleanup_failed' || record.worktreeMerge || readOnlyTarget(record)
        || !store.boardRouteAllowed(record.agentId, route.requestId)
        || rootOwnerIdForRecord(record) !== route.rootOwner
        || (!prior && !startedByRoute && route.taskId && task?.taskId !== route.taskId)
        || (!route.urgent && !hasReceipt && (route.taskId || startedByRoute || prior)
          && ['cancelled', 'failed'].includes(terminalRound(record)))
        || (!prior && route.urgent && migration?.requestId !== route.requestId && (!isBoardAuthority(route, route.rootOwner)
          || !canRouteMember(route.authorAgentId ? store.get(route.authorAgentId) : null, record, { urgent: true }))))) {
      store.finishBoardRoute(route, staleRoute);
      return false;
    }
    if (readOnlyTarget(record)) return false;
    if (prior) {
      const settled = finalizeBoardDispatch(record, route, prior, prior.boardAction ?? (startedByRoute ? task.boardAction : undefined) ?? 'woken');
      return checkOnly && !settled;
    }
    if (checkOnly) return true;
    if (!route.direct && startedByRoute) return false;
    if (migration && migration.requestId !== route.requestId) return false;
    if (route.direct && !migration && ((route.taskId && task?.taskId !== route.taskId)
        || rootOwnerIdForRecord(record) !== route.rootOwner || record.closed || record.worktreeMerge
        || (route.urgent && (!isBoardAuthority(route, route.rootOwner)
          || !canRouteMember(route.authorAgentId ? store.get(route.authorAgentId) : null, record, { urgent: true }))))) return false;
    if (!record.created) return false;
    if (route.direct && (task?.cancelRequested || !task || terminalRound(record) || record.state === 'idle')) return false;
    const message = route.direct ? (migration?.intent?.text ?? route.text) : boardPrompt(route.author, route.text);
    if (!task || record.state === "idle" || terminalRound(record)) {
      if (owesWork(record) || (task?.autoCleanupPending && record.lifetime === "once")) return false;
      const next = { ...record, state: "running", observation: undefined, error: undefined, sleep: undefined,
        task: { taskId: uid("task"), requestId: route.requestId, message, mode: "steer", state: "starting",
          priority: route.urgent ? 'high' : record.priority ?? 'normal',
          startedAt: now(), dispatches: [], answers: [], modelSelection: storedModelPin(record) ?? null,
          boardOnly: true,
          boardAction: route.urgent ? "woken-urgent" : "woken" } };
      invalidateRelease(next);
      if (!store.replaceTask(next, record, task ? { ...task } : undefined, { existingIntake: true, boardRoute: route })) {
        if (!store.boardRouteAllowed(record.agentId, route.requestId)) store.finishBoardRoute(route, staleRoute);
        return false;
      }
      try {
        await beginTask(next);
      } catch (error) {
        if (error.code !== 'board-route-stale') throw error;
        store.finishBoardRoute(route, staleRoute);
        return false;
      }
      const dispatch = next.task.dispatches.find(item => item.requestId === route.requestId);
      if (dispatch) finalizeBoardDispatch(next, route, dispatch, next.task.boardAction);
      return true;
    }
    if (task.cancelRequested || task.result || task.reports?.some(report => report.final)
        || store.hasFinalNotice(record.agentId, task.taskId)) return false;
    if (migration?.retryAt > Date.now()) return true;
    const view = migration ? record.observation ?? {} : await observeOwn(record);
    if (!route.urgent && (view.running || pendingIn(view).length || store.openQuestions(record).unanswered
        || store.openQuestions(record).undelivered || (task.answers ?? []).some(answer => !answer.dispatched))) return false;
    const cli = isHeadlessCli(targetOf(record));
    const old = task.dispatches.at(-1);
    const live = view.running === true || route.direct && (old?.state === 'sending'
      || old?.requestId && store.backendState(record.agentId)?.active === old.requestId);
    const stop = cli && Boolean(migration?.stop ?? (live && old?.requestId));
    let active = record;
    let proof = migration?.proof;
    if (route.urgent && cli) {
      const backend = await backendFor(record);
      if ((stop || route.direct) && !backend.preemptTurn) {
        if (!route.direct) store.finishBoardRoute(route, { action: "failed", error: { code: "preemption-unavailable" } });
        return false;
      }
      active = migration ? record : store.beginPreemption(record, route, { stop, oldRequestId: old?.requestId,
        authorize: route.direct ? current => current && rootOwnerIdForRecord(current) === route.rootOwner
          && (!route.authorAgentId || isBoardAuthority(route, route.rootOwner)
            && canRouteMember(store.get(route.authorAgentId), current, { urgent: true }))
          : current => current && store.boardRouteAllowed(current.agentId, route.requestId) });
      if (!active) return false;
      if (!old && !migration) await negotiateTree(active);
      if (stop && !proof) {
        try {
          proof = await backend.preemptTurn(active, { expectedRequestId: old.requestId });
        } catch (error) {
          active.task.preemption.retryAt = Date.now() + 1000;
          store.save(active);
          return true;
        }
        if (proof?.ok !== true || proof.stopped !== true) {
          store.abortPreemption(active, route.direct ? "preemption-unconfirmed" : undefined);
          if (!route.direct) store.finishBoardRoute(route, { action: "failed", error: { code: "preemption-unconfirmed" } });
          return true;
        }
        active.task.preemption.proof = { sessionId: proof.sessionId, sessionResumable: proof.sessionResumable, sessionCwd: proof.sessionCwd };
        store.save(active);
        proof = active.task.preemption.proof;
      }
    }
    if (stop && proof) {
      const native = store.backendState(active.agentId);
      if (native) {
        if (native.active === old.requestId) delete native.active;
        const target = targetOf(active);
        const sessionKey = target === "codex-cli" ? "threadId" : target === "agy-cli" ? "conversationId" : "sessionId";
        if (proof.sessionResumable === false) {
          native.started = false;
          delete native[sessionKey];
          delete native.sessionCwd;
        } else if (proof.sessionId) {
          native.started = true;
          native[sessionKey] = proof.sessionId;
          if (proof.sessionCwd) native.sessionCwd = proof.sessionCwd;
        }
        store.saveBackendState(active.agentId, native);
      }
    }
    const restartFresh = cli && route.urgent && (proof?.sessionResumable === false || !old);
    const action = stop ? "preempted" : route.urgent ? "woken-urgent" : "woken";
    const previous = active.task.dispatches.at(-1);
    if (stop && previous) Object.assign(previous, { state: "completed", preemptedBy: route.requestId });
    const prompt = restartFresh ? (active.task.dispatches[0]?.message ?? active.task.message) + "\n\n" + message : message;
    const dispatch = await sendDispatch(active, prompt, route.direct ? "urgent" : "board", [], route.requestId,
      stop ? { ...view, running: false } : view, {
        mode: "steer", priority: route.urgent ? (migration?.intent ?? route).priority ?? 'high' : active.priority ?? 'normal',
        ...(route.direct ? {
          model: (migration?.intent ?? route).model, rememberSettings: true,
        } : { boardAction: action }),
        ...(restartFresh ? { restartFresh: true } : {}),
      }).catch(error => {
        if (route.direct || error.code !== 'board-route-stale') throw error;
        store.finishBoardRoute(route, staleRoute);
      });
    if (!dispatch) return false;
    Object.assign(record, active);
    finalizeBoardDispatch(record, route, dispatch, action);
    return true;
  }

  async function routeBoardTarget(agentId) {
    const current = store.get(agentId);
    if (current && readOnlyTarget(current)) return;
    try {
      return await store.locked(agentId, async () => {
        const route = store.boardRoutes(agentId)[0];
        if (!route) return;
        const unavailable = { code: 'board-restore-failed', message: 'The archived member could not be restored.' };
        const fail = (error = unavailable) => store.finishBoardRoute(route, { action: 'failed', error: safeError(error) });
        const record = store.get(agentId);
        if (record && !record.closed) return routeBoardLocked(record, route);
        if (record) return;
        const stub = store.listAgentStubs(route.rootOwner).find(item => item.agentId === agentId);
        if (!stub || readOnlyTarget(stub) || !store.boardRouteAllowed(agentId, route.requestId)
            || (route.urgent && (!isBoardAuthority(route, route.rootOwner)
            || !canRouteMember(route.authorAgentId ? store.get(route.authorAgentId) : null, stub, { urgent: true })))) {
          return store.finishBoardRoute(route, { action: "failed", error: { code: "board-route-stale" } });
        }
        const findRevived = () => {
          const match = store.listMemberIdentities({ openOnly: true }).find(member => member.ownerId === stub.ownerId && member.revivedFrom === agentId);
          return match && store.get(match.agentId);
        };
        let revived = findRevived();
        if (!revived) {
          const parent = stub.parentAgentId && store.get(stub.parentAgentId);
          const detached = stub.parentAgentId && !parent;
          if (detached && (route.authorAgentId || route.rootOwner !== stub.ownerId)) {
            return store.finishBoardRoute(route, { action: 'failed', error: { code: 'board-route-stale' } });
          }
          const stubExtra = targetCallerExtraForOwner(stub.ownerId, { parentAgentId: parent?.agentId }, route);
          const parentWorkspace = parent?.workspace;
          const resume = !stub.parentAgentId || (parentWorkspace && stub.workspace
            && pathKey(parentWorkspace) === pathKey(stub.workspace));
          let created;
          try {
            created = await callCreate({ name: stub.name, lifetime: "once",
              target: stub.target, _revivedSessionId: resume ? stub.resumeSessionId : undefined,
              _revivedFrom: agentId, _revivedSettings: { ...stub, modelPin: storedModelPin(stub) } }, stubExtra);
          } catch (error) {
            if (error.code === 'board-route-stale'
                || store.intakeSealed() && !['agent-busy', 'round-finished'].includes(error.code)) return fail(error);
            throw error;
          }
          if (created.created !== true || created.error) {
            if (store.intakeSealed()) return fail(created.error);
            return;
          }
          revived = findRevived();
        }
        if (revived && !revived.created && store.intakeSealed()) {
          // A prior retry can have reserved this name before intake was sealed.
          revived = await store.locked(revived.agentId, () => {
            const pending = store.get(revived.agentId);
            if (pending && pending.revivedFrom === agentId && !pending.created && !pending.task && !pending.closed) {
              pending.state = 'failed';
              pending.error ??= unavailable;
              store.save(pending);
            }
            return store.get(revived.agentId);
          }, { waitMs: 40 });
        }
        if (!revived?.created && store.intakeSealed()) return fail(revived?.error);
        if (!revived?.created) return;
        const native = store.backendState(revived.agentId);
        const resumedSession = Boolean(stub.resumeSessionId)
          && [native?.threadId, native?.sessionId, native?.conversationId].includes(stub.resumeSessionId);
        if (!store.retargetBoardRoutes(agentId, revived.agentId, { resumedSession })) return;
        store.deleteAgentStub(agentId);
        const replacement = store.boardRoutes(revived.agentId)[0];
        await store.locked(revived.agentId, async () => {
          if (replacement) await routeBoardLocked(revived, replacement);
        }, { waitMs: 40 });
      }, { waitMs: 40 });
    } catch (error) {
      if (!["agent-busy", "round-finished"].includes(error.code)) {
        // A durable intent will be reconciled on the next monitor pass.
        const record = store.get(agentId);
        if (record) announceWork(record.agentId);
      }
    }
  }

  const pendingIn = view => (view?.questions ?? []).filter(question => question.state === 'pending');

  function closeCascadePullNotices(child) {
    const rows = new Map(store.submissionsInOrder(child.agentId, child.task.taskId)
      .filter(row => row.ownerId === child.ownerId && row.kind === 'report' && row.final)
      .map(row => [row.id, row]));
    const reports = new Map((child.task.reports ?? []).filter(report => report.final && !report.failure)
      .map(report => [report.sharedSubmission ?? bareReportId(report.id), report]));
    const blocked = (notice, id) => ({ ...notice, id: notice.id ?? submissionNoticeId(id),
      state: 'blocked', blockedAt: now(), nextAttemptAt: undefined, waitingForTree: undefined,
      error: { code: 'task-cancelled', message: 'The parent stopped this task before the final report was collected.' } });
    let changed = false;
    for (const [id, row] of rows) {
      const mirror = reports.get(id)?.delivery;
      if (row.delivery?.state !== 'pull_ready' || row.delivery.pullAck || row.delivery.receipt
          || mirror?.state === 'delivered' || awaitingNoticeReceipt(mirror)) continue;
      const notice = blocked(row.delivery, id);
      if (!store.saveSubmissionDelivery(id, notice, { expected: row.deliveryVersion })) continue;
      row.delivery = notice;
      changed = true;
    }
    for (const [id, report] of reports) {
      const row = rows.get(id);
      if (report.delivery?.state !== 'pull_ready' || report.delivery.pullAck || report.delivery.receipt
          || (row && !terminalNotice(row.delivery))) continue;
      report.delivery = row?.delivery ?? blocked(report.delivery, id);
      changed = true;
    }
    // A poll that read the child before stop must not restore its old mirror.
    if (changed && !store.save(child, { advanceTurn: true })) {
      throw worktreeError('agent-busy', 'The child task changed during stop. Retry stop.');
    }
  }

  async function entryCancel(args, extra, { surface } = {}) {
    const { name } = args;
    const owner = await queryContext(extra);
    const selected = extra?.contract === '2.6' && resolveMember(owner, args, extra, { write: true });
    const stop = async record => {
      requireWritableTarget(record);
      const replyName = selected ? record.name : name;
      if (!record.task || record.closed) return { name: replyName, accepted: false, state: record.state };
      const stoppedChildren = [];
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (!store.requestCancel(record)) {
          store.db.exec('ROLLBACK');
          return { name: replyName, accepted: false, state: store.get(record.agentId)?.state ?? 'removed' };
        }
        for (const child of store.descendantsOf([record.agentId])) {
          if (selected && !canAccessMember(owner, extra, child)) continue;
          if (readOnlyTarget(child) || child.closed || !child.task || !store.requestCancel(child)) continue;
          const current = store.get(child.agentId);
          stoppedChildren.push(current);
          closeCascadePullNotices(current);
        }
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        for (const child of stoppedChildren) store.touched(child.agentId);
        store.touched(record.agentId);
        throw error;
      }
      for (const child of stoppedChildren) await ensureWorker(child, { wake: true });
      await ensureWorker(store.get(record.agentId), { wake: true });
      return { name: replyName, accepted: false, queued: true, state: 'cancelling' };
    };
    if (!selected) return stop(named(owner, name, extra, { extended: surface === 'v2.5' }));
    return store.locked(selected.record.agentId, async () => {
      await queryContext(extra);
      return stop(recheckMember(owner, extra, selected.record, selected));
    });
  }

  async function entryDelete({ name, discardWorktree, discard_worktree } = {}, extra) {
    const owner = await context(extra);
    const record = requireWritableTarget(named(owner, name, extra));
    // An interrupted single-member kick owns this name: only that kick may finish it,
    // and its surviving children must never be closed by a whole-tree delete.
    if (record.cleanupSingleOnly) {
      return { name, deleted: false, queued: false, state: record.state, error: { code: 'cleanup-single-operation-pending' } };
    }
    const discard = discardWorktree === true || discard_worktree === true;
    const proof = await cleanupProof(record, { discardWorktree: discard });
    if (proof.error) return { name, deleted: false, state: record.state, error: proof.error };

    const queued = store.requestCleanup(record, proof.verified, { discardWorktree: discard });
    if (queued) await ensureWorker(store.get(record.agentId), { wake: true });
    const current = queued ? undefined : store.get(record.agentId);
    if (!queued && current?.cleanupSingleOnly) {
      return { name, deleted: false, queued: false, state: current.state, error: { code: 'cleanup-single-operation-pending' } };
    }
    return { name, deleted: false, queued, state: queued ? 'cleaning' : current?.cleanupRosterTicket ? 'cleanup-claimed' : 'removed',
      ...(isHeadlessCli(targetOf(record)) ? { nativeHistoryPolicy: 'retain' } : {}) };
  }

  async function entryPostBoard({ message, mentions, urgent = false, author: explicitAuthor } = {}, extra) {
    textMessage(message);
    if (typeof urgent !== "boolean") throw Object.assign(new Error("urgent must be a boolean."), { code: "invalid-arguments" });
    const caller = effectiveTrustedCaller(extra);
    const owner = await queryContext(extra);
    const saved = store.postBoardMessage(() => {
      const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
      const callerIdentity = owner.callerAgentId ? store.get(owner.callerAgentId)
        : !caller ? store.agentForCodexThread(callingThread(extra), { includeAutoClosed: true }) : undefined;
      const callerAgent = callerIdentity && store.get(callerIdentity.agentId);
      const author = callerAgent ? managedPath(callerAgent)
        : (typeof explicitAuthor === "string" && explicitAuthor.trim() ? explicitAuthor.trim() : ownerDisplayName);
      const parsedMentions = extractBoardMentions(message, mentions);
      const topology = parsedMentions.length ? teamTopology(store) : undefined;
      const active = topology?.members.filter(member => !member.closed
        && topology.ancestry(member).chain.some(ancestor => ancestor.ownerId === rootOwnerId)) ?? [];
      const stubs = store.listAgentStubs(rootOwnerId, { readOnly: true });
      const actor = { authorAgentId: callerAgent?.agentId ?? null,
        authorTaskId: caller ? caller.callerTaskId : callerAgent?.task?.taskId,
        authorRequestId: caller ? caller.callerRequestId : activeManagedRequestId(callerAgent?.task) };
      if (caller?.source === "managed-cli" && !boardActor(actor, rootOwnerId)) throw permissionDenied();
      if (urgent && callerAgent && !isBoardAuthority(actor, rootOwnerId)) throw permissionDenied();
      const routed = [];
      const seen = new Set();
      for (const mention of parsedMentions) {
        if (!mention) continue;
        const member = resolveBoardMention(mention, active, topology.path)
          ?? resolveBoardMention(mention, stubs, stub => stub.agentPath);
        if (!urgent && (member?.agentId && member.agentId === callerAgent?.agentId || !member && mention === "all")) continue;
        if ((urgent || member) && (!member || !canRouteMember(callerAgent, member, { urgent }))) {
          throw upwardBoardError(store, callerAgent, member) ?? permissionDenied();
        }
        if (member && readOnlyTarget(member) && urgent) requireWritableTarget(member);
        if (!member || readOnlyTarget(member)) {
          routed.push({ mention, action: "not-found" });
          continue;
        }
        if (seen.has(member.agentId)) continue;
        seen.add(member.agentId);
        routed.push({ mention, name: member.name, agentPath: member.agentPath ?? topology.path(member),
          targetAgentId: member.agentId, taskId: member.task?.taskId ?? null, action: "deferred" });
      }
      return { rootOwnerId, author, ...actor, text: message, mentions: parsedMentions, routed, urgent };
    });
    for (const { targetAgentId: id, action } of saved.routed) {
      if (!id || action !== 'deferred') continue;
      await routeBoardTarget(id);
      announceWork(id);
    }
    const result = store.listBoardMessages(saved.rootOwnerId, { afterSeq: saved.seq - 1, limit: 500 })
      .messages.find(item => item.seq === saved.seq) ?? saved;
    wakeWaiters();
    if (result.routed.some(item => item.action === "deferred")) await ensureMonitor();
    return { posted: true, seq: result.seq, message: result, mentions: saved.mentions, routed: result.routed };
  }

  async function entryReadBoard({ limit = 50, afterSeq = 0 } = {}, extra) {
    const owner = await queryContext(extra);
    const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
    const { messages, latestSeq } = store.listBoardMessages(rootOwnerId, { limit, afterSeq });
    const result = { rootOwnerId, messages, latestSeq };
    return effectiveTrustedCaller(extra)?.source === 'managed-cli'
      ? restrictManagedBoard(store, { callerAgentId: owner.callerAgentId, rootOwnerId }, result)
      : result;
  }

  // A confirmed kick can be interrupted after closing its single target and before
  // promoting the children. Only an explicit kick that keeps the children can select
  // such a closed row: removing its tree would destroy the members it promised to keep.
  const singleOperationPending = () => Object.assign(new Error(
    'An interrupted single-member kick is pending for this name; finish it with keep_children instead of removing its tree.'),
  { code: 'cleanup-single-operation-pending' });
  function selectKick(owner, selectors, extra, { keepChildren = true } = {}) {
    const pending = store.listMemberIdentities().filter(member => member.closed && member.cleanupSingleOnly);
    if (!pending.length) return resolveMember(owner, selectors, extra, { write: true });
    let ordinary, previousError;
    try { ordinary = resolveMember(owner, selectors, extra, { write: true }); }
    catch (error) {
      if (!['agent-not-found', 'permission-denied'].includes(error.code)) throw error;
      previousError = error;
    }
    const members = ordinary ? [ordinary.record, ...pending.filter(m => m.agentId !== ordinary.record.agentId)] : pending;
    let match;
    try {
      match = resolveMemberSelector(store, selectors, { members, write: true, pathFor: managedPath,
        access: member => canAccessMember(owner, extra, member) });
    } catch (error) {
      if (previousError && error.code === 'agent-not-found') throw previousError;
      throw error;
    }
    if (match.record === ordinary?.record) return ordinary;
    if (!keepChildren) throw singleOperationPending();
    const record = store.get(match.record.agentId);
    if (!record?.closed || !record.cleanupSingleOnly || !canAccessMember(owner, extra, record)
        || match.record.task?.taskId !== record.task?.taskId) throw permissionDenied();
    return { ...match, record, parentChain: memberChain(record) };
  }

  const archiveSelection = Symbol('resume archived member selection');

  async function entryManageTeam({
    action,
    target,
    name,
    parent,
    reparentTo,
    reparent_to,
    keepChildren,
    keep_children,
    killTree,
    kill_tree,
    discardWorktree,
    discard_worktree,
    message,
    model,
    effort,
    priority,
    subtree = false,
    taskKey,
    task_key,
    [archiveSelection]: revival,
    surface: parameterSurface,
  } = {}, extra, { surface = parameterSurface } = {}) {
    const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : '';
    const isDeleteAction = normalizedAction === 'delete' || normalizedAction === 'kick';
    const currentContract = extra?.contract === '2.6';
    const selectors = { name, target, taskKey, task_key };
    if (!['strays', 'adopt', 'kick', 'delete', 'merge', 'reparent', 'resume', 'sweep', 'stop', 'priority'].includes(normalizedAction)) {
      throw Object.assign(
        new Error('Unknown team action.'),
        { code: 'invalid-team-action' },
      );
    }
    const selection = { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
    const hasSelection = Object.keys(selection).length > 0;
    if (hasSelection && normalizedAction !== 'resume') {
      throw worktreeError('invalid-arguments', 'Only resume accepts model or effort.');
    }
    if (hasSelection && surface === LEGACY_SURFACE) {
      throw worktreeError('surface-upgrade-required', 'Resume model and effort require a v2.5.2 loopback service.');
    }
    if (normalizedAction === 'merge') {
      return mergeMember({ ...selectors, surface, discard: (discardWorktree ?? discard_worktree) === true }, extra);
    }
    if (normalizedAction === 'stop') return callCancel(currentContract ? selectors : { name: target }, extra, { surface });
    const locateCurrent = normalizedAction === 'priority' || currentContract && (isDeleteAction || ['reparent', 'resume'].includes(normalizedAction));
    const owner = await (locateCurrent || normalizedAction === 'resume' ? queryContext(extra) : context(extra));
    const rootOwnerId = resolveTeamRootOwnerId(owner, extra);
    if (effectiveTrustedCaller(extra)?.source === "managed-cli" && ["strays", "sweep", "adopt"].includes(normalizedAction)) {
      throw permissionDenied();
    }
    const callerWorkspace = owner.workspace ?? config.workspace;
    const normCallerWs = callerWorkspace ? pathKey(callerWorkspace) : null;
    const STRAY_IDLE_MS = 30 * 60 * 1000;
    const exitRequestId = isDeleteAction
      ? extra?._meta?.['futureaide/exitRequestId'] ?? randomUUID() : undefined;
    const batch = currentContract && isDeleteAction && Array.isArray(name);
    const readExit = id => store.readExitReceipt(owner.ownerId, id, owner.callerAgentId ?? null);
    const repeatKick = () => readExit(exitRequestId);
    const replayKick = receipt => receipt.status === 'completed' ? receipt.result
      : { action: normalizedAction, name: receipt.name, ok: false, error: receipt.error ?? { code: 'write-outcome-unknown',
        message: 'The original exit has no completed receipt. Inspect its recorded disposition before taking further action.' } };
    if (exitRequestId !== undefined) {
      if (typeof exitRequestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(exitRequestId)) {
        throw worktreeError('invalid-arguments', 'Invalid exit request identity.');
      }
      const receipt = repeatKick();
      if (receipt) {
        if (batch !== Boolean(receipt.batch)) throw worktreeError('invalid-arguments', 'The exit request identity is already in use.');
        return batch ? receipt.result : replayKick(receipt);
      }
    }

    const effectiveParent = parent !== undefined ? parent : (reparentTo !== undefined ? reparentTo : reparent_to);
    if (batch && (effectiveParent !== undefined || target !== undefined || taskKey !== undefined || task_key !== undefined)) {
      throw worktreeError('invalid-arguments', 'A batch delete only accepts a member name array and delete options.');
    }
    const managedCallerId = effectiveTrustedCaller(extra)?.source === "managed-cli" ? owner.callerAgentId : undefined;
    const effectiveKeepChildren = (killTree === true || kill_tree === true)
      ? false
      : (keepChildren !== undefined
        ? keepChildren !== false
        : (keep_children !== undefined ? keep_children !== false : true));
    const selected = locateCurrent && !batch && (isDeleteAction
      ? selectKick(owner, selectors, extra, { keepChildren: effectiveKeepChildren })
      : resolveMember(owner, selectors, extra, { write: true, revive: normalizedAction === 'resume' && !managedCallerId }));
    let parentChain = selected?.parentChain;
    if (managedCallerId && locateCurrent && !batch) {
      const caller = effectiveTrustedCaller(extra);
      authorizeManagedTool(store, caller, 'FAC_team', { action: isDeleteAction ? 'delete' : normalizedAction, ...selectors, parent: effectiveParent },
        extra);
    }
    if (normalizedAction === 'priority') {
      if (!priorities.includes(priority) || typeof subtree !== 'boolean') {
        throw worktreeError('invalid-arguments', 'Choose high, normal or low priority and a boolean subtree flag.');
      }
      const select = () => {
        const root = requireWritableTarget(recheckMember(owner, extra, selected.record, selected));
        const members = [root, ...(subtree ? store.descendantsOf([root.agentId]) : [])];
        for (const member of members) {
          requireWritableTarget(member);
          if (member.closed || member.cleanupRosterTicket || !canAccessMember(owner, extra, member, { write: true })) {
            throw permissionDenied();
          }
        }
        return members;
      };
      const ids = select().map(member => member.agentId).sort();
      const update = index => index === ids.length
        ? store.setTeamPriority(ids, select, priority)
        : store.locked(ids[index], () => update(index + 1), { waitMs: 0 });
      const members = await update(0);
      for (const member of members) announceWork(member.agentId);
      return { action: 'priority', ok: true, name: selected.record.name, priority, subtree, updated: members.map(r => r.name) };
    }
    const withActionLock = (record, action) => currentContract ? store.locked(record.agentId, async () => {
      await queryContext(extra);
      return action(recheckMember(owner, extra, record, { mapping: selected?.mapping, parentChain }));
    }) : isDeleteAction ? store.locked(record.agentId, () => {
      const current = store.get(record.agentId);
      if (exitBindingVersion(current) !== exitBindingVersion(record) || !store.stillCurrentTurn(record)) {
        throw worktreeError('worktree-binding-changed', 'The original exit target changed while waiting.');
      }
      return action(current);
    }) : action(record);

    const relocateMovedDirs = async movedList => {
      const scopedRoot = path.resolve(config.stateDirectory, 'scoped');
      for (const item of movedList ?? []) {
        if (!item?.oldOwnerId || !item?.newOwnerId || item.oldOwnerId === item.newOwnerId) continue;
        forgetBackend({ agentId: item.agentId });
        const srcDir = path.join(scopedRoot, item.oldOwnerId, item.agentId);
        const dstDir = path.join(scopedRoot, item.newOwnerId, item.agentId);
        try {
          if (!await plainDirectoryPath(scopedRoot, srcDir)) continue;
          await plainDirectoryPath(scopedRoot, dstDir);
          await mkdir(path.dirname(dstDir), { recursive: true });
          await plainDirectoryPath(scopedRoot, dstDir);
          try { await rename(srcDir, dstDir); }
          catch {
            await cp(srcDir, dstDir, { recursive: true, force: true });
            await removeScopedDirectory(srcDir);
          }
        } catch { /* A moved roster entry must never remove an unverified state tree. */ }
      }
    };

    const reconcileAdoptedDirs = async () => {
      const scopedRoot = path.resolve(config.stateDirectory, 'scoped');
      for (const { agentId, adoptedFromOwner } of store.list(rootOwnerId)) {
        if (!adoptedFromOwner) continue;
        await store.locked(agentId, async () => {
          const live = store.get(agentId);
          if (live?.ownerId !== rootOwnerId || live.adoptedFromOwner !== adoptedFromOwner) return;
          const source = path.join(scopedRoot, adoptedFromOwner, agentId);
          const destination = path.join(scopedRoot, rootOwnerId, agentId);
          try {
            if (await plainDirectoryPath(scopedRoot, source)) {
              await mkdir(path.dirname(destination), { recursive: true });
              if (await plainDirectoryPath(scopedRoot, destination)) return;
              await rename(source, destination);
            }
            forgetBackend({ agentId });
            store.completeAdoptRelocation(agentId, rootOwnerId, adoptedFromOwner);
          } catch { /* Leave the binding for the next project adoption to reconcile. */ }
        }, { waitMs: 0 });
      }
    };

    const scanStrays = (graph, nowMs = Date.now()) => {
      const allOpen = graph.members.filter(r => !r.cleanupRosterTicket && !r.closed);
      const byTeamRoot = new Map();
      for (const rec of allOpen) {
        const tRoot = graph.root(rec);
        let arr = byTeamRoot.get(tRoot);
        if (!arr) { arr = []; byTeamRoot.set(tRoot, arr); }
        arr.push(rec);
      }
      const lostErrorCodes = new Set([
        'calling-context-unavailable',
        'codex-thread-not-found',
        'claude-session-not-found',
        'agy-conversation-not-found',
        'host-ownership-mismatch',
      ]);
      const strays = [];
      // A parent closed by an interrupted single-member kick still owns its children:
      // that kick promotes them when it is finished. The closed-parent fallback of the
      // topology carries no lifecycle marks, so the pending set is read from the roster.
      let pendingSingle;
      const singleKickPending = parentRec => parentRec.cleanupSingleOnly === true
        || (pendingSingle ??= new Set(store.listMemberIdentities()
          .filter(member => member.closed && member.cleanupSingleOnly).map(member => member.agentId))).has(parentRec.agentId);
      for (const rec of allOpen) {
        const recRoot = graph.root(rec);
        const parentRec = graph.get(rec.parentAgentId);
        const brokenParent = Boolean(
          rec.parentAgentId
          && (!parentRec || parentRec.closed || ['cleaning', 'cleanup_failed'].includes(parentRec.state))
          && !(parentRec && singleKickPending(parentRec)),
        );
        let staleForeignSession = false;
        if (!brokenParent && recRoot !== rootOwnerId) {
          const peers = byTeamRoot.get(recRoot) ?? [rec];
          const anyRunning = peers.some(p => p.state === 'running' || p.state === 'creating');
          if (!anyRunning) {
            const ownerDoc = store.owner(recRoot);
            const latestStamp = Math.max(
              ...peers.map(p => Date.parse(p.updatedAt ?? p.createdAt ?? '') || 0),
              Date.parse(ownerDoc?.createdAt ?? '') || 0,
            );
            const hasLostError = peers.some(p => lostErrorCodes.has(p.error?.code));
            if (!ownerDoc || hasLostError || (latestStamp > 0 && nowMs - latestStamp >= STRAY_IDLE_MS)) {
              staleForeignSession = true;
            }
          }
        }
        if (brokenParent || staleForeignSession) {
          strays.push({ record: rec, details: {
            agentId: rec.agentId,
            name: rec.name,
            agentPath: graph.path(rec),
            ownerId: rec.ownerId,
            rootOwnerId: recRoot,
            parentAgentId: rec.parentAgentId ?? null,
            target: targetOf(rec),
            lifetime: rec.lifetime,
            state: rec.state,
            workspace: rec.rootWorkspace ?? rec.workspace ?? null,
            strayReason: brokenParent ? 'broken-parent' : 'stale-session',
            updatedAt: rec.updatedAt ?? rec.createdAt ?? null,
          } });
        }
      }
      return strays;
    };

    const discard = discardWorktree === true || discard_worktree === true;
    const forcePurgeSingleRecord = async (rec, { discard: explicitDiscard = false, beforePurge, exit, validate } = {}) => {
      const signal = extra?.signal;
      const disposition = exit?.receipt.members.find(member => member.agentId === rec.agentId);
      const fresh = store.get(rec.agentId);
      const check = (current = store.get(rec.agentId)) => {
        signal?.throwIfAborted();
        if (exitBindingVersion(current) !== exitBindingVersion(rec)) {
          throw worktreeError('worktree-binding-changed', 'The original exit target changed before cleanup.');
        }
        if (!store.stillCurrentTurn(rec) || !sameCleanupTarget(fresh, current)) {
          throw worktreeError('cleanup-tree-changed', 'The cleanup target changed.');
        }
        if (exit && !effectiveKeepChildren && current.cleanupSingleOnly) throw singleOperationPending();
        validate?.(current);
        store.assertExitMembersAvailable([rec.agentId], exit?.reservation?.holder);
        exit?.check?.(current);
        return true;
      };
      check();
      if (!fresh.nativeDestroyed && ['sending', 'unknown'].includes(fresh.cleanupDestroyIntent)) {
        throw worktreeError('native-outcome-unconfirmed', 'The previous native cleanup has no confirmed receipt.');
      }
      const dir = agentDirectory(fresh);
      const save = () => store.saveExitReceipt(exit.ownerId, exit.receipt);
      const stopNative = async () => {
        check();
        if (!fresh.nativeDestroyed) {
          const backend = exit ? await backendFor(requireWritableTarget(fresh))
            : !readOnlyTarget(fresh) ? await backendFor(fresh).catch(() => undefined) : undefined;
          check();
          if (typeof backend?.destroy === 'function') {
            if (fresh.cleanupDestroyIntent == null
                && !store.compareAndSetCleanupIntent(fresh, null, 'ready', { allowOpen: true, singleOnly: !exit || effectiveKeepChildren })) {
              throw worktreeError('cleanup-tree-changed', 'The cleanup target changed.');
            }
            await destroyWithReceipt(fresh, backend);
          } else if (exit) {
            throw worktreeError('native-cleanup-unverified', 'The original native session has no confirmed cleanup.');
          } else if (typeof backend?.cancel === 'function') {
            await backend.cancel().catch(() => {});
          }
        }
        const cage = killProcessCage({ pids: [], turnDir: dir, sessionId: fresh.sessionId });
        if (exit) {
          const outcome = await cage;
          if (outcome.ok !== true) throw worktreeError(outcome.code ?? 'native-cleanup-unverified', 'The original process tree has no confirmed cleanup.');
          disposition.process = 'stopped';
          save();
        } else await cage.catch(() => {});
      };
      if (fresh.worktreePath) {
        const outcome = await removeOwnedWorktree(fresh, { force: explicitDiscard, signal, beforeRemove: stopNative, recheck: check });
        if (exit) disposition.worktree = outcome?.missing ? 'absent' : 'removed';
      } else {
        await stopNative();
        if (exit) disposition.worktree = 'none';
      }
      if (exit) save();
      await beforePurge?.();
      check();
      if (exit) await removeScopedDirectory(dir);
      else await removeScopedDirectory(dir).catch(() => {});
      const removed = store.remove(fresh, { exit, deleteStub: true, validate: current => {
        check(current);
        exit?.validateRemoval?.(current);
      } });
      if (removed !== false) await removeMemberFolder(fresh);
      forgetBackend(fresh);
    };

    const resolveOptionalParentRecord = parentSpec => {
      if (parentSpec === undefined || parentSpec === null || parentSpec === '' || parentSpec === 'root') {
        if (currentContract && managedCallerId && normalizedAction === 'reparent') throw permissionDenied();
        return managedCallerId ? store.get(managedCallerId) : null;
      }
      return currentContract ? resolveMember(owner, { name: parentSpec }, extra).record : named(owner, String(parentSpec), extra);
    };
    if (normalizedAction === 'strays') {
      const strays = scanStrays(teamTopology(store)).map(item => item.details);
      return { action: 'strays', ok: true, strays, total: strays.length };
    }

    if (normalizedAction === 'sweep') {
      const sweepable = record => !['running', 'creating'].includes(record.state);
      const graph = teamTopology(store);
      const strays = scanStrays(graph).map(item => item.record).filter(sweepable);
      const strayIds = new Set(strays.map(record => record.agentId));
      const depthOf = id => {
        let depth = 0;
        let cur = graph.get(id);
        const seen = new Set();
        while (cur?.parentAgentId && !seen.has(cur.agentId)) {
          seen.add(cur.agentId);
          depth += 1;
          cur = graph.get(cur.parentAgentId);
        }
        return depth;
      };
      const protectedIds = new Set();
      const preflighted = [];
      for (const identity of strays) {
        // The scan selects the session. Preflight may only add its full binding.
        const original = store.get(identity.agentId);
        if (!original || original.ownerId !== identity.ownerId
            || (original.sessionId ?? null) !== identity.sessionId
            || original.task?.taskId !== identity.task?.taskId) continue;
        const proof = await cleanupProof(original);
        if (!proof.error && exitBindingVersion(proof.verified[0]) === exitBindingVersion(original)) {
          preflighted.push(original);
          continue;
        }
        protectedIds.add(original.agentId);
        for (const child of store.descendantsOf([original.agentId])) protectedIds.add(child.agentId);
      }
      const ordered = preflighted.filter(record => !protectedIds.has(record.agentId))
        .sort((a, b) => depthOf(b.agentId) - depthOf(a.agentId));
      const sweptNames = [];
      for (const original of ordered) {
        const id = original.agentId;
        const binding = exitBindingVersion(original);
        const stillStray = current => current && exitBindingVersion(current) === binding && sweepable(current)
          && scanStrays(teamTopology(store)).some(item => item.record.agentId === id);
        try {
          await store.locked(id, async () => {
            const current = store.get(id);
            if (!stillStray(current)) return;
            if ((await cleanupProof(current)).error || !stillStray(store.get(id))) return;
            const children = store.childrenOf(id);
            if (children.some(child => strayIds.has(child.agentId))) return;
            for (const child of children) store.reparentAgent(child.agentId, current.parentAgentId ?? null);
            await forcePurgeSingleRecord(original, { validate: live => {
              // Our cleanup fence closes the row and removes it from the live scan.
              if (!(live.cleanupSingleOnly ? sameCleanupTarget(current, live) : stillStray(live))
                  || store.childrenOf(id).length) {
                throw worktreeError('worktree-binding-changed', 'The original member is no longer eligible for sweeping.');
              }
            } });
            sweptNames.push(current.name);
          }, { waitMs: 0 });
        } catch (error) {
          if (!['agent-busy', 'worktree-binding-changed', 'parent-missing', 'worktree-shared'].includes(error.code)) throw error;
        }
      }
      store.pruneExpiredTaskKeys();
      wakeWaiters();
      return { action: 'sweep', ok: true, sweptCount: sweptNames.length, sweptNames };
    }

    if (normalizedAction === 'adopt') {
      const graph = teamTopology(store);
      if (name !== undefined && target !== undefined && name.trim() !== target.trim()) {
        throw worktreeError('invalid-arguments', 'Choose one member by name or use the matching legacy target.');
      }
      const requestedTarget = name ?? target;
      const trimmedTarget = typeof requestedTarget === 'string' ? requestedTarget.trim() : '';
      const resolvedParent = resolveOptionalParentRecord(effectiveParent);
      const transfer = (ids, nestedAgentIds) => store.transferAgentsToOwner(ids, rootOwnerId, { nestedAgentIds });
      if (!trimmedTarget || trimmedTarget === 'auto' || trimmedTarget === 'project') {
        const all = store.listMemberIdentities();
        const ids = new Set(all.map(member => member.agentId));
        const sameWorkspace = workspace => !normCallerWs || !workspace || pathKey(workspace) === normCallerWs;
        const oldOwnersToAdopt = new Set();
        const adoptedNames = [];
        for (const identity of all) {
          if (identity.closed || identity.cleanupRosterTicket || ids.has(identity.parentAgentId)
              || identity.ownerId === rootOwnerId || readOnlyTarget(identity)) continue;
          const root = store.get(identity.agentId);
          if (!root || root.ownerId !== identity.ownerId || (root.parentAgentId ?? null) !== (identity.parentAgentId ?? null)) continue;
          const foreignOwner = root.ownerId;
          const eligible = (candidate, parent) => candidate.ownerId === foreignOwner
            && sameWorkspace(store.owner(foreignOwner)?.workspace ?? candidate.rootWorkspace ?? candidate.workspace)
            && (!parent || rootOwnerIdForRecord(parent) === rootOwnerId);
          if (!eligible(root)) continue;
          const members = [root, ...store.descendantsOf([root.agentId])];
          if (members.some(readOnlyTarget)) continue;
          const { moved } = store.transferAgentsToOwner(members.filter(member => member.ownerId === foreignOwner).map(member => member.agentId),
            rootOwnerId, { nestedAgentIds: members.map(member => member.agentId),
              projectTree: { members, parent: resolvedParent, eligible } });
          if (!moved.length) continue;
          oldOwnersToAdopt.add(foreignOwner);
          const names = new Map(moved.map(member => [member.agentId, member.name]));
          adoptedNames.push(...members.map(member => names.get(member.agentId) ?? member.name));
        }
        for (const ownerDoc of store.listOwners()) {
          if (ownerDoc?.ownerId && ownerDoc.ownerId !== rootOwnerId && sameWorkspace(ownerDoc.workspace)) oldOwnersToAdopt.add(ownerDoc.ownerId);
        }
        const assets = store.transferOwnerTeamAssets([...oldOwnersToAdopt], rootOwnerId,
          oldOwner => {
            const current = teamTopology(store, { openOnly: false });
            return !current.members.some(member => member.ownerId === oldOwner || current.root(member) === oldOwner);
          });
        await reconcileAdoptedDirs();
        wakeWaiters();
        return {
          action: 'adopt',
          mode: 'project',
          ok: true,
          ownerId: rootOwnerId,
          adoptedCount: adoptedNames.length,
          adoptedNames,
          transferredOwners: assets.transferredOwners,
          boardMessagesTransferred: assets.boardMoved,
          stubsTransferred: assets.stubsMoved,
        };
      }

      // Adopt by explicit old ownerId
      if (trimmedTarget.startsWith('owner-') && trimmedTarget !== rootOwnerId) {
        const foreignMembers = graph.members.filter(r => !r.closed && (r.ownerId === trimmedTarget || graph.root(r) === trimmedTarget));
        if (foreignMembers.length > 0 || store.owner(trimmedTarget)) {
          foreignMembers.forEach(requireWritableTarget);
          if (resolvedParent) {
            for (const m of foreignMembers) {
              if (!m.parentAgentId || !foreignMembers.some(p => p.agentId === m.parentAgentId)) {
                store.reparentAgent(m.agentId, resolvedParent.agentId);
              }
            }
          }
          const { moved } = transfer(foreignMembers.map(m => m.agentId));
          await relocateMovedDirs(moved);
          const assets = store.transferOwnerTeamAssets([trimmedTarget], rootOwnerId);
          wakeWaiters();
          return {
            action: 'adopt',
            mode: 'owner',
            ok: true,
            ownerId: rootOwnerId,
            adoptedCount: moved.length,
            adoptedNames: moved.map(m => m.name),
            boardMessagesTransferred: assets.boardMoved,
            stubsTransferred: assets.stubsMoved,
          };
        }
      }

      // Adopt a specific live stray/foreign agent by agentId, path, or name
      const allOpen = graph.members.filter(r => !r.cleanupRosterTicket && !r.closed);
      const candidateRecord = !revival && (allOpen.find(r => r.agentId === trimmedTarget)
        ?? allOpen.find(r => graph.root(r) !== rootOwnerId && (graph.path(r) === trimmedTarget || r.name === trimmedTarget))
        ?? allOpen.find(r => (graph.path(r) === trimmedTarget || r.name === trimmedTarget) && Boolean(r.parentAgentId && !graph.get(r.parentAgentId))));
      if (candidateRecord) {
        const subtree = [candidateRecord, ...store.descendantsOf([candidateRecord.agentId])];
        subtree.forEach(requireWritableTarget);
        const oldOwnerSet = new Set(subtree.map(r => r.ownerId));
        store.reparentAgent(candidateRecord.agentId, resolvedParent ? resolvedParent.agentId : null);
        const { moved } = transfer(subtree.map(r => r.agentId));
        await relocateMovedDirs(moved);
        for (const oldOw of oldOwnerSet) {
          if (oldOw !== rootOwnerId && store.count(oldOw) === 0) {
            store.transferOwnerTeamAssets([oldOw], rootOwnerId);
          }
        }
        const adoptedRootName = moved.find(m => m.agentId === candidateRecord.agentId)?.name ?? candidateRecord.name;
        let sent;
        if (typeof message === 'string' && message.trim()) {
          sent = await callSend({ name: managedPath(store.get(candidateRecord.agentId)), message: message.trim() }, extra);
        }
        wakeWaiters();
        return {
          action: 'adopt',
          mode: 'agent',
          ok: true,
          name: adoptedRootName,
          agentId: candidateRecord.agentId,
          parentAgentId: resolvedParent?.agentId ?? null,
          adoptedCount: moved.length,
          adoptedNames: moved.map(m => m.name),
          ...(sent?.taskKey ? { taskKey: sent.taskKey, wakeCmd: buildWakeCmd(owner, sent.taskKey) } : {}),
        };
      }

      // Revive a finished veteran stub from team_agent_stubs
      const stub = store.findAgentStubGlobal(trimmedTarget, rootOwnerId);
      if (stub) {
        requireWritableTarget(stub);
        if (revival && (stub.agentId !== revival.agentId || stub.target !== revival.target
            || (revival.rootOwnerId && (stub.rootOwnerId !== revival.rootOwnerId || stub.closedAt !== revival.closedAt
              || store.get(stub.agentId))))) {
          throw worktreeError('round-finished', 'The archived member changed before it could be resumed.');
        }
        const createExtra = resolvedParent
          ? targetCallerExtraForOwner(rootOwnerId, { parentAgentId: resolvedParent.agentId })
          : extra;
        const destination = resolvedParent?.workspace ?? callerWorkspace;
        const resumeSessionId = destination && stub.workspace && pathKey(destination) === pathKey(stub.workspace)
          ? stub.resumeSessionId : undefined;
        const created = await callCreate({
          name: stub.name,
          lifetime: 'persistent',
          target: stub.target,
          _revivedSettings: { ...stub, modelPin: storedModelPin(stub) },
          ...revival?.selection,
          _revivedSessionId: resumeSessionId,
        }, createExtra);
        if (created.created === true && !created.error) store.deleteAgentStub(stub.agentId);
        let sent;
        if (created.created === true && !created.error && typeof message === 'string' && message.trim()) {
          sent = await callSend({ name: resolvedParent ? `${managedPath(resolvedParent)}/${created.name}` : created.name, message: message.trim() }, extra);
        }
        wakeWaiters();
        return {
          action: 'adopt',
          mode: 'revived-stub',
          ok: created.created === true && !created.error,
          name: created.name,
          revived: true,
          resumedSession: Boolean(resumeSessionId && created.created),
          parentAgentId: resolvedParent?.agentId ?? null,
          ...(sent?.taskKey ? { taskKey: sent.taskKey, wakeCmd: buildWakeCmd(owner, sent.taskKey) } : {}),
          ...(created.error ? { error: created.error } : {}),
        };
      }

      throw Object.assign(
        new Error(`No adoptable team, stray subagent, or stub matched “${trimmedTarget}”.`),
        { code: 'agent-not-found' },
      );
    }

    if (normalizedAction === 'reparent') {
      if (!selected && (typeof target !== 'string' || !target.trim())) {
        throw Object.assign(new Error('reparent requires target.'), { code: 'invalid-arguments' });
      }
      const initial = selected?.record ?? named(owner, target.trim(), extra);
      return withActionLock(initial, async record => {
        const resolvedParent = resolveOptionalParentRecord(effectiveParent);
        const updated = store.reparentAgent(record.agentId, resolvedParent ? resolvedParent.agentId : null);
        if (updated.ownerId !== rootOwnerId) {
          const { moved } = store.transferAgentsToOwner([updated.agentId], rootOwnerId);
          await relocateMovedDirs(moved);
        }
        const refreshed = store.get(record.agentId);
        wakeWaiters();
        return {
          action: 'reparent',
          ok: true,
          name: refreshed.name,
          agentId: refreshed.agentId,
          parentAgentId: refreshed.parentAgentId ?? null,
          parentName: refreshed.parentAgentId ? (store.get(refreshed.parentAgentId)?.name ?? null) : null,
          agentPath: managedPath(refreshed),
        };
      });
    }

    if (isDeleteAction) {
      const kickRecord = async (record, { requestId = exitRequestId, proof: checkedProof, authorize,
        promotion, reservation, verifyTopology, checkPromotion } = {}) => {
        const original = readExit(requestId);
        if (original?.batch) throw worktreeError('invalid-arguments', 'The exit request identity is already in use.');
        if (original) return replayKick(original);
        const descendants = checkedProof?.verified.slice(1) ?? store.descendantsOf([record.agentId]);
        if (!effectiveKeepChildren && [record, ...descendants].some(member => member.cleanupSingleOnly)) {
          throw singleOperationPending();
        }
        store.assertExitMembersAvailable([record.agentId, ...descendants.map(member => member.agentId)], reservation?.holder);
        const receipt = store.beginExitReceipt(owner, requestId, record,
          effectiveKeepChildren ? [record] : [record, ...descendants],
          { keepChildren: effectiveKeepChildren, discardWorktree: discard, parent: effectiveParent ?? null });
        if (!receipt) throw worktreeError('write-outcome-unknown', 'The original exit reservation is already in use.');
        const exit = { ownerId: owner.ownerId, receipt, reservation, check: authorize };
        const start = () => {
          receipt.status = 'unknown';
          store.saveExitReceipt(exit.ownerId, receipt);
        };
        const finish = () => {
          wakeWaiters();
          return receipt.result;
        };
        const proof = checkedProof ?? await cleanupProof(record, { discardWorktree: discard });
        if (proof.error) {
          receipt.error = batch ? proof.error : { code: proof.error.code };
          store.saveExitReceipt(exit.ownerId, receipt);
          return { action: normalizedAction, name: record.name, ok: false, error: proof.error };
        }
        if (currentContract && !batch) recheckMember(owner, extra, record, selected);

        if (effectiveKeepChildren) {
          const explicitNewParent = !batch && effectiveParent !== undefined ? resolveOptionalParentRecord(effectiveParent) : undefined;
          const promotedParentId = batch ? promotion?.agentId ?? null : explicitNewParent !== undefined
            ? explicitNewParent?.agentId ?? null : record.parentAgentId ?? null;
          if (promotedParentId) {
            const descendantsSet = new Set(store.descendantsOf([record.agentId]).map(d => d.agentId));
            if (promotedParentId === record.agentId || descendantsSet.has(promotedParentId)) {
              throw Object.assign(new Error('Cannot reparent surviving children under the kicked subagent or its own subtree.'), { code: 'reparent-cycle' });
            }
          }
          const directChildren = store.childrenOf(record.agentId);
          const survivingSubtree = reservation ? descendants
            : [...directChildren, ...store.descendantsOf(directChildren.map(c => c.agentId))];
          exit.validateRemoval = () => {
            reservation?.assertHeld();
            if (store.childrenOf(record.agentId).length || (survivingSubtree.length && promotion
                && exitBindingVersion(store.get(promotion.agentId)) !== exitBindingVersion(promotion))) {
              throw worktreeError('worktree-binding-changed', 'The original parent binding changed before removal.');
            }
          };
          exit.finalResult = () => ({
            action: normalizedAction,
            ok: true,
            name: record.name,
            agentId: record.agentId,
            keepChildren: true,
            newParentAgentId: promotedParentId,
            promotedChildren: directChildren.map(c => store.get(c.agentId)?.name ?? c.name),
            removedNames: [record.name],
          });
          start();
          await forcePurgeSingleRecord(record, { discard, exit, beforePurge: async () => {
            await checkPromotion?.();
            if (!reservation) {
              for (const child of directChildren) store.reparentAgent(child.agentId, promotedParentId);
            }
            if (survivingSubtree.length > 0) {
              const { moved } = store.transferAgentsToOwner(survivingSubtree.map(s => s.agentId), rootOwnerId, {
                exitHolder: reservation?.holder,
                ...(reservation ? { promotion: { parentId: promotedParentId,
                  children: directChildren.map(child => child.agentId), verify: verifyTopology } } : {}),
              });
              await relocateMovedDirs(moved);
              await checkPromotion?.();
            }
          } });
          return finish();
        }

        const removedNames = [...descendants.map(d => d.name), record.name];
        exit.finalResult = () => ({
          action: normalizedAction,
          ok: true,
          name: record.name,
          agentId: record.agentId,
          keepChildren: false,
          promotedChildren: [],
          removedNames,
        });
        start();
        exit.validateRemoval = current => {
          reservation?.assertHeld();
          if (store.childrenOf(current.agentId).length) {
            throw worktreeError('worktree-binding-changed', 'The original subtree changed before member removal.');
          }
        };
        for (const child of [...descendants].reverse()) {
          await store.locked(child.agentId, () => forcePurgeSingleRecord(child, { discard, exit }),
            { waitMs: 0, exitHolder: reservation?.holder });
        }
        await forcePurgeSingleRecord(record, { discard, exit });
        return finish();
      };
      if (!batch) {
        if (!selected && (typeof target !== 'string' || !target.trim())) {
          throw worktreeError('invalid-arguments', `${normalizedAction} requires target.`);
        }
        const initial = selected?.record ?? named(owner, target.trim(), extra);
        return withActionLock(initial, kickRecord);
      }

      const caller = effectiveTrustedCaller(extra);
      const authorize = (args, currentOwner = owner) => {
        if (currentOwner.ownerId !== owner.ownerId || currentOwner.callerAgentId !== owner.callerAgentId
            || resolveTeamRootOwnerId(currentOwner, extra) !== rootOwnerId) throw permissionDenied();
        if (args && caller?.source === 'managed-cli') {
          authorizeManagedTool(store, caller, 'FAC_team', { action: 'delete', ...args }, extra);
        }
      };
      const requireMember = (record, currentOwner = owner) => {
        if (!canAccessMember(currentOwner, extra, record)) throw permissionDenied();
        return requireWritableTarget(record);
      };
      const itemError = (error, inputName) => ({ action: normalizedAction, name: inputName, ok: false, error: safeError(error) });
      const itemIds = new Map();
      const freeze = inputName => {
        try {
          authorize({ name: inputName });
          const { record } = selectKick(owner, { name: inputName }, extra, { keepChildren: effectiveKeepChildren });
          requireMember(record);
          if (!itemIds.has(record.agentId)) itemIds.set(record.agentId, randomUUID());
          return { inputName, requestId: itemIds.get(record.agentId), ...exitIdentity(record) };
        } catch (error) {
          return { inputName, error: safeError(error) };
        }
      };
      const frozenByName = new Map();
      const entries = name.map(inputName => {
        if (!frozenByName.has(inputName)) frozenByName.set(inputName, freeze(inputName));
        return frozenByName.get(inputName);
      });
      // The batch reserves only the original identities. Each member reserves its own exit after the locked check.
      const batchReceipt = store.beginBatchExitReceipt(owner, exitRequestId, entries);
      if (!batchReceipt) {
        const existing = repeatKick();
        if (existing?.batch) return existing.result;
        throw worktreeError('write-outcome-unknown', 'The original batch exit reservation is already in use.');
      }

      const changed = () => worktreeError('worktree-binding-changed', 'The original exit target changed before cleanup.');
      const frozenRecord = identity => {
        const current = store.get(identity.agentId);
        if (!sameExitIdentity(identity, current)) throw changed();
        return current;
      };
      const promotionFor = record => {
        if (!effectiveKeepChildren || !record.parentAgentId) return null;
        const parent = store.get(record.parentAgentId);
        if (!parent) throw changed();
        return parent;
      };
      const pathsFor = member => [...new Set([member.workspace, member.repoRoot, member.worktreePath,
        member.worktreeMerge?.target, member.worktreeMerge?.isolation?.tree,
        hasWorktreeEvidence(member) ? member.repoRoot ?? member.rootWorkspace ?? config.workspace : undefined].filter(Boolean))];
      const readRepo = async workspace => {
        try { return worktreePathKey(await commonDir(workspace)); } catch { return null; }
      };
      const snapshot = async (members, promotion) => {
        const carry = promotion && members.length > 1 ? promotion : null;
        const affected = carry ? [...members, carry] : members;
        const affectedPaths = affected.map(pathsFor);
        const paths = [...new Set(affectedPaths.flat())];
        const repos = await Promise.all(paths.map(readRepo));
        const byPath = new Map(paths.map((workspace, index) => [workspace, repos[index]]));
        const promotionRepos = carry ? pathsFor(carry).map(workspace => byPath.get(workspace)) : [];
        return { affected, members: affected.map(member => member.agentId), promotionRepos,
          topology: JSON.stringify([exitTopologyVersion(affected), promotionRepos]),
          commonDirs: [...new Set(repos.filter(Boolean))],
          verified: affectedPaths.every(memberPaths => memberPaths.length) && repos.every(Boolean) };
      };
      const inspectTarget = async identity => {
        const currentOwner = await queryContext(extra);
        authorize(undefined, currentOwner);
        const result = store.readBatchExitItem(owner, batchReceipt, identity.index);
        if (result) return { result };
        const record = requireMember(frozenRecord(identity), currentOwner);
        const promotion = promotionFor(record);
        authorize({ target: record.agentId }, currentOwner);
        const members = [record, ...store.descendantsOf([record.agentId])];
        for (const member of members) requireMember(member, currentOwner);
        return { record, members, promotion };
      };
      const result = await batchKick(name, {
        resolve(_inputName, index) {
          const entry = entries[index];
          if (entry.error) throw Object.assign(new Error(entry.error.message), entry.error);
          return { ...entry, index };
        },
        async inspect(identity) {
          const plan = await inspectTarget(identity);
          return plan.result ? plan : snapshot(plan.members, plan.promotion);
        },
        execute(identity, { check }) {
          return store.locked(identity.agentId, async lockHolder => {
            const { record, promotion, result: alreadyExited } = await inspectTarget(identity);
            if (alreadyExited) return alreadyExited;
            const proof = await cleanupProof(record, { discardWorktree: discard });
            const resources = await snapshot(proof.verified, promotion);
            const carry = proof.verified.length > 1 ? promotion : null;
            const reauthorize = member => {
              const current = requireMember(member);
              if (caller?.source === 'managed-cli' && current.closed && current.cleanupDestroyIntent && !current.cleanupSingleOnly) {
                // The original selection is fenced by its exit reservation. Once it closes, verify
                // the caller directly and keep the subtree check in requireMember above.
                const verified = verifyManagedCaller(store, { agentId: caller.callerAgentId, taskId: caller.callerTaskId,
                  requestId: caller.callerRequestId, target: caller.target, ownerId: caller.ownerId, workspace: caller.workspace });
                if (verified.rootOwnerId !== rootOwnerId) throw permissionDenied();
              } else authorize({ target: current.agentId });
              return current;
            };
            const version = exitTopologyVersion(proof.verified);
            const verifyTopology = () => {
              const current = [frozenRecord(identity), ...store.descendantsOf([record.agentId])];
              if (current.some(member => member.cleanupRosterTicket || member.task?.preemption)
                  || exitTopologyVersion(current) !== version || (carry
                    && exitBindingVersion(store.get(carry.agentId)) !== exitBindingVersion(carry))) return false;
              current.forEach(reauthorize);
              return true;
            };
            const reservation = await check(resources, () => store.reserveExitPlan(resources.affected, resources.commonDirs,
              { lockHolder, verify: verifyTopology, verified: resources.verified }));
            const checkPromotion = carry && (async () => {
              const repos = await Promise.all(pathsFor(carry).map(readRepo));
              reservation.assertHeld();
              if (exitBindingVersion(store.get(carry.agentId)) !== exitBindingVersion(carry)
                  || repos.some((repo, index) => repo !== resources.promotionRepos[index])) throw changed();
            });
            try {
              return await kickRecord(record, { requestId: identity.requestId, proof, promotion, reservation, verifyTopology,
                checkPromotion, authorize: member => { reservation.assertHeld(); return reauthorize(member); } });
            } finally {
              reservation.release();
            }
          });
        },
        onError: itemError,
      });
      batchReceipt.status = 'completed';
      batchReceipt.result = result;
      store.saveExitReceipt(owner.ownerId, batchReceipt);
      return result;
    }

    // action === 'resume'
    store.assertIntakeOpen();
    if (!selected && (typeof target !== 'string' || !target.trim())) {
      throw Object.assign(new Error('resume requires target.'), { code: 'invalid-arguments' });
    }
    const trimmedTarget = selected ? selected.record.agentId : target.trim();
    const caller = effectiveTrustedCaller(extra);
    const authorizeResume = () => {
      if (caller?.source !== 'managed-cli') return;
      if (!managedCallerId) throw permissionDenied();
      authorizeManagedTool(store, { ...caller, callerAgentId: managedCallerId }, 'FAC_team',
        { action: 'resume', ...(selected ? { target: selected.record.agentId } : { target: trimmedTarget }), ...selection }, extra);
    };
    authorizeResume();
    const validateSelection = async member => {
      if (!hasSelection) return;
      requireWritableTarget(member);
      const pin = await resolveRequestedPin(member, selection);
      if (effort !== undefined && pin?.effortSource === 'persisted') {
        throw worktreeError('model-catalog-unavailable', 'The target catalog is unavailable for validating the requested effort.');
      }
      if (effort !== undefined && pin?.effortAdjustment) {
        throw worktreeError('effort-not-supported', 'The selected model does not support the requested reasoning effort.',
          { availableEfforts: pin.effortAdjustment.supportedEfforts });
      }
    };
    let record;
    let prevalidated = false;
    if (selected?.archived) {
      record = await reviveForResume(selected.record);
      parentChain = memberChain(record);
    } else if (selected) {
      record = selected.record;
    } else {
      try {
        record = named(owner, trimmedTarget, extra, { extended: surface === CURRENT_SURFACE });
      } catch (err) {
        if (err?.code !== 'agent-not-found' || managedCallerId) throw err;
        const stub = store.getAgentStub(rootOwnerId, trimmedTarget, { readOnly: true })
          ?? store.listAgentStubs(undefined, { readOnly: true })
            .find(member => [member.agentId, member.agentPath, member.name].includes(trimmedTarget));
        if (!stub) throw err;
        record = await reviveForResume(stub);
      }
    }

    async function reviveForResume(stub) {
      await validateSelection({ ...stub, modelPin: storedModelPin(stub) });
      prevalidated = true;
      const byId = currentContract || hasSelection;
      const adopted = await callManageTeam({
        action: 'adopt',
        target: byId ? stub.agentId : trimmedTarget,
        ...(byId ? { [archiveSelection]: { agentId: stub.agentId, target: stub.target, selection,
          ...(currentContract ? { rootOwnerId, closedAt: stub.closedAt } : {}) } } : {}),
        ...(effectiveParent !== undefined ? { parent: effectiveParent } : {}),
      }, extra);
      if (adopted.error) throw worktreeError(adopted.error.code, adopted.error.message);
      if (currentContract && adopted.parentAgentId) {
        const parentRecord = store.get(adopted.parentAgentId);
        if (!parentRecord) throw worktreeError('round-finished', 'The restored member’s parent is unavailable.');
        return named(owner, `${managedPath(parentRecord)}/${adopted.name}`, extra, { extended: true });
      }
      return named(owner, adopted.name, extra);
    }
    requireWritableTarget(record);
    await checkWorkdirBinding(record, owner);
    if (!prevalidated) await validateSelection(record);
    const continuationMessage = typeof message === 'string' && message.trim()
      ? message.trim()
      : '请从中断处继续完成原定任务，完工调 FAC_report({ message, final: true })。';

    const buildHandoffPrompt = async rec => {
      const archived = store.historyFor(rec.agentId);
      const latestTask = rec.task ?? archived.at(-1);
      const originalTaskText = latestTask?.message ? compactText(latestTask.message, 1500) : '（未找到原任务描述）';
      let changedList = attributedChanges(rec, rec.observation ?? {});
      if (!changedList.length) {
        const liveDiff = await workspaceDiff(rec).catch(() => null);
        if (liveDiff?.changes?.length) changedList = liveDiff.changes;
      }
      const filesSummary = changedList.length
        ? changedList.slice(0, 20).map(f => `- ${f.operation ?? 'modified'}: ${f.path}`).join('\n')
        : '（未检测到已改文件）';

      const timeline = [];
      if (latestTask?.taskId) {
        for (const sub of store.submissionsInOrder(rec.agentId, latestTask.taskId, 0)) {
          timeline.push({
            at: sub.created ?? '',
            line: `- [${sub.kind === 'ask' ? '提问' : (sub.final ? '终报' : '进展')}] ${compactText(sub.message, 300)}`,
          });
        }
      }
      for (const rep of latestTask?.reports ?? []) {
        if (!rep.failure && rep.message && !String(rep.id ?? '').startsWith('submission:')) {
          timeline.push({
            at: rep.createdAt ?? '',
            line: `- [${rep.final ? '终报' : '进展'}] ${compactText(rep.message, 300)}`,
          });
        }
      }
      for (const ans of latestTask?.answers ?? []) {
        if (ans.message) {
          timeline.push({
            at: ans.created ?? '',
            line: `- [上级答复] ${compactText(ans.message, 300)}`,
          });
        }
      }
      timeline.sort((a, b) => String(a.at).localeCompare(String(b.at)));
      const recentThree = timeline.slice(-3).map(t => t.line);
      const progressSummary = recentThree.length ? recentThree.join('\n') : '（暂无历史汇报或问答）';

      return [
        '[跨账号无缝交接续跑]',
        '1. 原定任务：',
        originalTaskText,
        '',
        '2. 工作区已改文件摘要：',
        filesSummary,
        '',
        '3. 最近进展与问答（最近 3 条）：',
        progressSummary,
        '',
        '4. 本轮续跑要求：',
        continuationMessage,
      ].join('\n');
    };

    const resumeMovedOn = () => Object.assign(new Error('This member changed while it was being resumed.'), { code: 'round-finished' });
    const resetStoppedRecordForNextTurn = async (previous, { newAccount = false } = {}) => {
      const publicError = previous.task && publicResult(previous).error;
      const snapshot = previous.task && {
        ...previous.task,
        ...(publicError ? { error: publicError } : {}),
        changes: attributedChanges(previous, previous.observation ?? {}),
        coverage: treeCoverage(previous, previous.observation ?? {}),
        tree: publicTree(previous, previous.observation ?? {}),
      };
      const target = targetOf(previous);
      const agy = target === 'agy-cli';
      const observed = (agy && !newAccount) || target === 'codex-cli'
        ? await observeOwn(previous).catch(() => undefined) : undefined;
      const codexReplay = (observed?.usageDetails ?? previous.task?.usageDetails)?.source === 'codex-cli';
      const nativeUsage = observed ? observed.agentUsage : codexReplay ? previous.usage : undefined;
      const archivedUsage = agy || codexReplay ? undefined : sumTwoUsages(previous.historicalUsage, previous.task?.usage);
      const cleaned = {
        ...previous,
        modelPin: isHeadlessCli(target) ? storedModelPin(previous) : previous.modelPin,
        state: 'idle',
        closed: false,
        error: undefined,
        sleep: undefined,
        nextAttemptAt: undefined,
        retryAttempts: 0,
        task: undefined,
        ...(agy || codexReplay ? { historicalUsage: undefined, usage: nativeUsage }
          : archivedUsage ? { historicalUsage: archivedUsage, usage: archivedUsage } : {}),
        // Only account handoff discards the native request list. Carry its
        // reconciled member total once, never its last thread counter.
        ...(newAccount && codexReplay ? { codexPriorSessionsUsage: nativeUsage } : {}),
        updatedAt: now(),
        ...(newAccount ? { sessionId: uid('session-codex'), created: false, host: undefined,
          profileId: currentRoute?.profileId } : {}),
      };
      delete cleaned.autoCleanupClosed;
      if (!store.resetTaskForResume(cleaned, previous, snapshot, { resetBackend: newAccount })) throw resumeMovedOn();
      return cleaned;
    };

    const mismatchCodes = new Set([
      'host-ownership-mismatch',
      'codex-thread-not-found',
      'claude-session-not-found',
      'agy-conversation-not-found',
      'session-not-found',
      'thread-not-found',
      'account-switched',
    ]);

    authorizeResume();
    const live = store.get(record.agentId);
    if (!live || live.sessionId !== record.sessionId || !store.stillCurrentTurn(record)) throw resumeMovedOn();

    // Stop stuck active process if currently running before resuming
    if (record.state === 'running' || record.state === 'creating') record = await withActionLock(record, async fresh => {
      try {
        const b = await backendFor(fresh);
        await b.cancel?.();
      } catch {}
      const stopped = store.get(fresh.agentId);
      if (!stopped || stopped.sessionId !== fresh.sessionId || !store.stillCurrentTurn(fresh)) throw resumeMovedOn();
      return stopped;
    });

    let needsHandoff = mismatchCodes.has(record.error?.code) || mismatchCodes.has(record.task?.treeUnavailable);
    const targetBackend = targetOf(record);
    let currentRoute = null;
    if (isHeadlessCli(targetBackend)) {
      currentRoute = await resolveManagedCliRoute(targetBackend, cliConfigForRecord(record)).catch(() => null);
      const nativeState = store.backendState(record.agentId);
      if (targetBackend === 'claude-cli' && nativeState?.claudeConfigDir) {
        const config = cliConfigForRecord(record);
        const pool = await claudeHomePool({ config, directory: record.workspace });
        const selected = pool ? selectClaudeHome(pool, await readClaudeHomesState(pool.statePath))?.claudeConfigDir
          : resolveClaudeHome({ config });
        if (selected && pathKey(nativeState.claudeConfigDir) !== pathKey(selected)) {
          needsHandoff = true;
          currentRoute = { ...currentRoute, claudeConfigDir: selected };
        }
      }
      const priorProfile = record.profileId ?? record.host?.profileId ?? nativeState?.profileId ?? null;
      if (priorProfile && currentRoute?.profileId && priorProfile !== currentRoute.profileId) {
        needsHandoff = true;
      }
      if (!needsHandoff && targetBackend === 'codex-cli' && nativeState?.codexHome && currentRoute?.codexHome
          && pathKey(nativeState.codexHome) !== pathKey(currentRoute.codexHome)) {
        needsHandoff = true;
      }
    }
    if (!needsHandoff) {
      try {
        await checkHost(record);
      } catch (err) {
        if (mismatchCodes.has(err?.code)) needsHandoff = true;
        else throw err;
      }
    }

    const executeAccountHandoff = async (original, expected = original) => {
      const handoffPrompt = await buildHandoffPrompt(original);
      const freshRec = await store.locked(expected.agentId, async () => {
        authorizeResume();
        if (currentContract) {
          await queryContext(extra);
          recheckMember(owner, extra, expected, {
            parentChain, mapping: selected?.mapping?.taskId === expected.task?.taskId ? selected?.mapping : undefined,
          });
        }
        if (expected.workdirBinding) await checkWorkdirBinding(expected, owner);
        const cleaned = await resetStoppedRecordForNextTurn(expected, { newAccount: true });
        await prepare(cleaned);
        if (store.get(cleaned.agentId)?.sessionId !== cleaned.sessionId || !store.stillCurrentTurn(cleaned)) throw resumeMovedOn();
        if (currentRoute?.profileId || currentRoute?.codexHome || currentRoute?.claudeConfigDir) {
          const ns = store.backendState(cleaned.agentId) ?? { seq: 0, requests: {}, answers: {}, answered: [] };
          store.saveBackendState(cleaned.agentId, {
            ...ns,
            ...(currentRoute.profileId ? { profileId: currentRoute.profileId } : {}),
            ...(currentRoute.codexHome ? { codexHome: currentRoute.codexHome } : {}),
            ...(currentRoute.claudeConfigDir ? { claudeConfigDir: currentRoute.claudeConfigDir } : {}),
          });
        }
        return cleaned;
      });
      const addr = managedPath(freshRec);
      const sent = await callSend({ name: addr, message: handoffPrompt, ...selection, ...(surface ? { surface } : {}) },
        currentContract ? { ...extra, [expectedMemberTurn]: { record: freshRec, parentChain } } : extra);
      const wakeCmd = buildWakeCmd(owner, sent.taskKey);
      return {
        action: 'resume',
        ok: true,
        name: freshRec.name,
        agentPath: addr,
        mode: 'handoff-new-account',
        taskKey: sent.taskKey,
        ...(wakeCmd ? { wakeCmd } : {}),
      };
    };

    if (needsHandoff) {
      return executeAccountHandoff(record);
    }

    // Attempt native session resume first; if native session is unreachable on the active account, fall back to handoff!
    const snapshotBeforeNative = structuredClone(record);
    record = await withActionLock(record, async fresh => {
      if (terminalRound(fresh) || fresh.state === 'running' || fresh.state === 'reconnecting' || fresh.error) {
        authorizeResume();
        if (fresh.workdirBinding) await checkWorkdirBinding(fresh, owner);
        fresh = await resetStoppedRecordForNextTurn(fresh);
      }
      if (!fresh.created) await prepare(fresh);
      return fresh;
    });
    try {
      const addr = managedPath(record);
      const sent = await callSend({ name: addr, message: continuationMessage, ...selection, ...(surface ? { surface } : {}) },
        currentContract ? { ...extra, [expectedMemberTurn]: { record, parentChain } } : extra);
      if (sent?.error && mismatchCodes.has(sent.error.code)) {
        return executeAccountHandoff(snapshotBeforeNative, record);
      }
      // Trigger one immediate poll on headless CLI so synchronous session/account errors surface immediately if mocked
      if (isHeadlessCli(targetBackend)) {
        await callPoll(record.agentId).catch(() => {});
        const postPoll = store.get(record.agentId);
        const lastDisp = postPoll?.task?.dispatches?.at(-1);
        const errCode = postPoll?.error?.code ?? lastDisp?.failure?.code ?? lastDisp?.error?.code;
        if (errCode && mismatchCodes.has(errCode)) {
          const receipt = store.resolveTaskKey(record.ownerId, sent.taskKey, { readOnly: true });
          if (!receipt?.taskId || receipt.agentId !== postPoll?.agentId || receipt.taskId !== postPoll.task?.taskId
              || (lastDisp?.requestId ?? postPoll.task.requestId) !== sent.requestId) throw resumeMovedOn();
          return executeAccountHandoff(snapshotBeforeNative, postPoll);
        }
      }
      const wakeCmd = buildWakeCmd(owner, sent.taskKey);
      return {
        action: 'resume',
        ok: true,
        name: record.name,
        agentPath: addr,
        mode: 'native-resume',
        taskKey: sent.taskKey,
        ...(wakeCmd ? { wakeCmd } : {}),
      };
    } catch (err) {
      if (mismatchCodes.has(err?.code)) {
        return executeAccountHandoff(snapshotBeforeNative, record);
      }
      throw err;
    }
  }

  return {
    cleanupProof, clearRecord, pendingIn, routeBoardLocked, permissionDenied, routeBoardTarget,
    removeOwnedWorktree, entryCancel, entryDelete, entryPostBoard, entryReadBoard, entryManageTeam,
  };
}
