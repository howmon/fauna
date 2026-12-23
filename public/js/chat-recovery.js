// A restored window is an observer. Never dispatch client tools from history.
function restoreForegroundChats() {
  for (const conv of state.conversations) {
    const user = conv.messages?.at(-1);
    if (!conv._streaming && !conv._sending && user?.role === 'user' && user.turnId && user.chatRunId) {
      observeForegroundChat(conv, user);
    }
  }
}

function observeForegroundChat(conv, user) {
  if (conv._attachedChat || getConv(conv.id) !== conv || conv.messages.at(-1) !== user) return;
  const runId = user.chatRunId;
  const attached = { label: 'Reconnecting to chat...', cursor: 0 };
  conv._attachedChat = attached;
  conv._activeRunId = runId;
  conv._activeTurnId = user.turnId;
  conv._streaming = true;
  conv._cancelled = false;
  const owns = () => getConv(conv.id) === conv && conv._attachedChat === attached
    && conv._activeRunId === runId && !conv._cancelled;
  function paint() {
    renderConvList();
    if (state.currentId === conv.id) {
      setBusy(conv._streaming);
      if (conv._streaming) ensureStreamingPlaceholder(conv);
      else {
        purgeConvDom(conv.id);
        loadConversation(conv.id, { preserveAppPage: true });
      }
    }
  }
  function detach() {
    delete conv._attachedChat;
    delete conv._livePlan;
    conv._streaming = false;
    conv._activeRunId = null;
    conv.lastRunId = runId;
  }
  async function poll() {
    if (!owns() || attached.busy) return;
    attached.busy = true;
    clearTimeout(attached.timer);
    try {
      const query = new URLSearchParams({ conversationId: conv.id, projectId: conv.projectId || '',
        turnId: user.turnId, after: String(attached.cursor) });
      const response = await fetch('/api/agent-runs/' + encodeURIComponent(runId) + '/chat-view?' + query,
        { signal: AbortSignal.timeout(10000) });
      if (!owns()) return;
      if (response.status === 404 || response.status === 409) {
        detach();
        paint();
        showToast('Chat history unavailable. Review the run before retrying.');
        return;
      }
      if (!response.ok) throw new Error('Chat status unavailable: ' + response.status);
      const view = await response.json();
      if (!owns()) return;
      if (conv.messages.at(-1) !== user) {
        detach();
        paint();
        return;
      }
      if (view.unchanged) return;
      if (view.id !== runId || view.turnId !== user.turnId || view.conversationId !== conv.id
        || (view.projectId || null) !== (conv.projectId || null)) throw new Error('Chat identity changed');
      attached.content = view.content;
      attached.label = view.label || 'Fauna is working';
      conv._livePlan = view.plan;
      if (view.status === 'running' || (view.status === 'paused' && !view.decision)) {
        if (view.status === 'paused') attached.label = 'Waiting for permission. Review in Runs.';
        attached.cursor = view.cursor;
        paint();
        return;
      }
      detach();
      if (view.status === 'interrupted') {
        const mode = localStorage.getItem('fauna-chat-recovery') || 'off';
        if ((mode === 'quit' || (mode === 'restart' && view.restart)) && conv._resumeAttempted !== runId) {
          conv._resumeAttempted = runId;
          const execution = captureExecution(conv, []);
          execution.resumeGeneration = view.generation;
          execution.resumeRunId = runId;
          purgeConvDom(conv.id);
          if (state.currentId === conv.id) loadConversation(conv.id, { preserveAppPage: true });
          await streamResponse(conv, execution);
          return;
        }
      }
      if (view.decision) conv._waitingForUserAction = view.decision;
      const fallback = view.decision ? 'Waiting for your decision.' : 'Execution interrupted. Review the run before continuing.';
      const message = { role: 'assistant', turnId: user.turnId, timestamp: view.updatedAt,
        content: [view.content, view.error].filter(Boolean).join('\n\n') || fallback, activity: view.activity, plan: view.plan,
        taskOutcome: view.outcome || { status: view.status === 'completed' ? 'DONE' : 'BLOCKED' } };
      commitAssistantConversationTurn(conv, message, false);
      conv.updatedAt = message.timestamp;
      saveConversations();
      if (typeof _syncConvToServer === 'function') _syncConvToServer(conv.id);
      paint();
      if (view.decision && state.currentId === conv.id) renderDecisionPrompt(view.decision, conv);
    } catch (error) {
      console.warn('[chat] Reattachment failed:', error.message);
      if (owns()) {
        attached.cursor = 0;
        attached.label = 'Connection interrupted. Retrying...';
        paint();
      }
    } finally {
      attached.busy = false;
      if (owns()) attached.timer = setTimeout(poll, 1000);
    }
  }
  attached.refresh = poll;
  paint();
  poll();
}

function wakeForegroundChats() {
  for (const conv of state.conversations) {
    delete conv._chatSuspended;
    conv._touchChatWatchdog?.();
    conv._attachedChat?.refresh();
  }
}

window.faunaApp?.onChatSuspend?.(() => {
  for (const conv of state.conversations) {
    if (conv._streaming) conv._chatSuspended = true;
  }
});
window.faunaApp?.onChatWake?.(wakeForegroundChats);
window.addEventListener('online', wakeForegroundChats);
