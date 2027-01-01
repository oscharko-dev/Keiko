// #3591: a slow gateway is not a broken gateway, and no gateway timeout text blames the size of the
// request.
export const ERROR_TEXT_EN_MESSAGES = {
  "chat.error.title.unknown": "Something went wrong",
  "chat.error.title.request": "Request failed",
  "chat.error.title.tooBroad": "Narrow the connected-source question",
  "chat.error.title.tooBroad.remediation":
    "Ask about a specific file, folder, symbol, identifier, or exact phrase. For broad questions over large project folders, narrow the Files scope first.",
  "chat.error.modelChecking.title": "The model is still being checked",
  "chat.error.attachmentsUnsaved.title": "Your attachments are not saved yet",
  "chat.error.attachmentCleanup.title": "The image copy is removed later",
  "chat.error.skillSelection.title": "The skill selection could not be updated",
  "chat.error.clarification.message": "Keiko needs more context to search the connected sources.",
  "chat.error.clarification.empty": "The connected source contains nothing that can be searched.",
  "chat.error.clarification.unsearchable": "The connected source could not be searched.",
  "chat.error.clarification.examples": "For example:",
  "chat.error.clarification.title": "Keiko needs more context",
  "chat.error.clarification.remediation":
    "Name a specific file, an identifier, an error message, or an exact phrase.",
  "chat.error.modelHeld.title": "Choose another model",
  "chat.error.modelHeld.message": "The selected model can't answer right now.",
  "chat.error.modelHeld.remediation": "Choose another model, or try this one again later.",
  "chat.error.modelRemoved.title": "Choose another model",
  "chat.error.modelRemoved.message": "The model chosen for this chat is no longer available.",
  "chat.error.modelRemoved.remediation": "Choose another model to continue.",
  "chat.error.modelNotReady.title": "Model verification needed",
  "chat.error.modelNotReady.message":
    "A readiness check is missing, no longer valid, or failed for the selected model.",
  "chat.error.modelNotReady.remediation":
    "Open Settings > Models, run the readiness check for the selected model, then send your message again.",
  "chat.error.capabilityUnavailable.title": "Model capability unavailable",
  "chat.error.capabilityUnavailable.message":
    "The selected model cannot currently run the required Chat capabilities.",
  "chat.error.capabilityUnavailable.remediation":
    "Choose an available Chat model that supports the required capabilities.",
  "chat.error.scopeChanged.title": "Connected sources changed",
  "chat.error.scopeChanged.message":
    "The connected sources changed in the meantime. The request was not run with an outdated source list.",
  "chat.error.scopeChanged.remediation":
    "Check the Chat's current sources, then send your request again.",
  "chat.error.jiraAuthentication.title": "Jira authentication failed",
  "chat.error.jiraAuthentication.waitTitle": "A new Jira token is needed",
  "chat.error.jiraAuthentication.message":
    "Jira rejected the token of this connection. It may have expired or been revoked.",
  "chat.error.jiraAuthentication.remediation":
    "Open the Knowledge Pods window, replace the token on the Jira Pod and verify the connection. This Chat and its draft stay as they are. Before requesting another change, check its outcome in Jira.",
  "chat.error.knowledgePodUnavailable.title": "Knowledge Pod unavailable",
  "chat.error.knowledgePodUnavailable.message":
    "The selected Knowledge Pod no longer exists or is being deleted. Choose another Knowledge Pod.",
  "chat.error.knowledgePodUnavailable.remediation":
    "The list has been refreshed. Pick a Knowledge Pod from it.",
  "chat.error.knowledgeStoreUnavailable.title": "Knowledge Pods cannot be checked",
  "chat.error.knowledgeStoreUnavailable.message":
    "The Knowledge Pod store is unavailable, so the selection could not be checked. Try again in a moment.",
  "chat.error.knowledgeStoreUnavailable.remediation": "If this keeps happening, restart Keiko.",
  "chat.error.jiraPodUnavailable.title": "Jira Pod no longer available",
  "chat.error.jiraPodUnavailable.message":
    "The Jira Pod bound to this chat is no longer available. Choose a Jira Pod again.",
  "chat.error.jiraPodUnavailable.remediation":
    "Open the Connectors menu above the conversation and switch on a Jira Pod, then send your message again.",
  "chat.error.jiraSignInCheck.title": "Keiko could not confirm your Jira sign-in",
  "chat.error.jiraSignInCheck.message": "Open Knowledge Pods and verify the Jira connection.",
  "chat.error.jiraPodVerification.title": "Jira Pod needs verification",
  "chat.error.jiraPodVerification.message":
    "The Jira Pod must be verified again before this chat can use it. Verify it in the Knowledge Pods window.",
  "chat.error.jiraPodVerification.remediation":
    "Open the Knowledge Pods window, verify the Jira connection, then send your message again.",
  "chat.error.jiraPodConnectionChanged.title": "Jira connection changed",
  "chat.error.jiraPodConnectionChanged.message":
    "The Jira connection changed after this chat chose its Jira Pod. Choose the Jira Pod again.",
  "chat.error.jiraPodConnectionChanged.remediation":
    "Open the Connectors menu above the conversation and switch the Jira Pod on again, then send your message again.",
  "chat.error.jiraPodUnsupportedVersion.title": "This Jira release is not supported",
  "chat.error.jiraPodUnsupportedVersion.message":
    "The Jira Pod runs a release Keiko cannot work with: Keiko requires Jira Data Center 10.3.0 or later.",
  "chat.error.jiraPodUnsupportedVersion.remediation": "Upgrade Jira, or choose another Jira Pod.",
  "chat.error.gatewayTimeout.title": "Model gateway did not answer in time",
  "chat.error.gatewayTimeout.message":
    "The model gateway did not complete the request within Keiko's wait limit. Keiko keeps waiting for minutes on a slow gateway, so this usually means the gateway or the model stalled — not that the request was too large.",
  "chat.error.gatewayTimeout.remediation":
    "Retry, or check gateway URL, proxy, and deployment in Settings if it keeps happening.",
  "chat.error.timeLimit.title": "Keiko's time limit ran out",
  "chat.error.timeLimit.message":
    "Keiko stopped waiting at its own time limit for this step. This does not mean the model or the gateway failed.",
  "chat.error.timeLimit.remediation":
    "Send it again. If it happens again, ask a narrower question or connect fewer sources.",
  "chat.error.gatewayOutputExhausted.title": "Model ran out of output budget",
  "chat.error.gatewayOutputExhausted.message":
    "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry.",
  "chat.error.gatewayOutputExhausted.remediation":
    "Raise the model's max output tokens in Settings, or switch to a model with a smaller reasoning share, then retry.",
  "chat.error.streamStalled.title": "Connection to the answer interrupted",
  "chat.error.streamStalled.message":
    "The connection to Keiko delivered nothing for a minute. The answer was stopped.",
  "chat.error.streamStalled.remediation":
    "Send the message again. If it keeps happening, check the network, the proxy, or whether Keiko restarted.",
  "chat.error.contextOverflow.title": "Request larger than the context window",
  "chat.error.contextOverflow.message":
    "The request exceeds the model's context window. If the provider reports its window, Keiko adopts it.",
  "chat.error.contextOverflow.remediation":
    "Shorten the message, start a new chat, or choose a model with a larger context window.",
  "chat.error.attemptAdmission.title": "Request attempt limit reached",
  "chat.error.attemptAdmission.message":
    "Keiko stopped further model attempts to stay within this request's limits. An earlier attempt may have used tokens even though no answer was received.",
  "chat.error.attemptAdmission.remediation":
    "Check the model gateway before sending a new request.",
  "chat.error.imageUnavailable.message":
    "Keiko keeps an attached image for a short time and for the current browser connection only. Attach it again and ask once more.",
  "chat.error.attachmentOversized.message": "Attached content is too large. Shorten or remove it.",
  "chat.error.group.retry.title": "Please try again",
  "chat.error.group.retry.remediation":
    "Send your message again in a moment. If it keeps happening, give the Support ID to whoever runs Keiko.",
  "chat.error.group.stopped.title": "Stopped",
  "chat.error.group.stopped.message": "This answer was stopped.",
  "chat.error.group.stopped.remediation": "Send your message again if you still want an answer.",
  "chat.error.group.inProgress.title": "An answer is still being written",
  "chat.error.group.inProgress.message": "This chat is still working on the previous message.",
  "chat.error.group.inProgress.remediation":
    "Wait for the answer to finish, or stop it, then send your message.",
  "chat.error.group.modelDeclined.title": "The model declined this request",
  "chat.error.group.modelDeclined.message":
    "The model chose not to answer this request. Sending it again unchanged gets the same result.",
  "chat.error.group.modelDeclined.remediation": "Rephrase the request or ask in a different way.",
  "chat.error.group.gatewaySignIn.title": "The model gateway refused the sign-in",
  "chat.error.group.gatewaySignIn.message":
    "Keiko's access key for the model gateway was not accepted.",
  "chat.error.group.gatewaySignIn.remediation":
    "Only the person who runs the model gateway can fix this: the sign-in (API key) has to be renewed in Settings.",
  "chat.error.group.proxyUnreachable.title": "The proxy cannot be reached",
  "chat.error.group.proxyUnreachable.message":
    "Keiko cannot reach the proxy that leads to the model gateway.",
  "chat.error.group.proxyUnreachable.remediation":
    "Ask the person who runs the network to check the proxy address and that the proxy is running.",
  "chat.error.group.proxySignIn.title": "The proxy asks for a sign-in",
  "chat.error.group.proxySignIn.message":
    "The proxy in front of the model gateway rejected Keiko's sign-in or needs one.",
  "chat.error.group.proxySignIn.remediation":
    "Ask the person who runs the network for the proxy credentials and enter them in Settings.",
  "chat.error.group.proxyFailed.title": "The connection through the proxy failed",
  "chat.error.group.proxyFailed.message":
    "The proxy could not set up the connection to the model gateway.",
  "chat.error.group.proxyFailed.remediation":
    "Try again. If it keeps happening, ask the person who runs the network to check the proxy and the gateway address.",
  "chat.error.group.proxyBlocked.title": "The proxy blocks the model gateway",
  "chat.error.group.proxyBlocked.message":
    "A rule of the proxy blocks the connection to the model gateway.",
  "chat.error.group.proxyBlocked.remediation":
    "The network team has to allow this connection; changing Keiko's settings does not help.",
  "chat.error.group.gatewayCertificate.title": "The gateway's certificate is not trusted",
  "chat.error.group.gatewayCertificate.message":
    "The secure connection to the model gateway failed because its certificate is not accepted.",
  "chat.error.group.gatewayCertificate.remediation":
    "Ask the person who runs the model gateway to add the right certificate authority in the gateway settings.",
  "chat.error.group.configChanged.title": "The model settings changed",
  "chat.error.group.configChanged.message":
    "The model gateway settings changed while your message was being sent.",
  "chat.error.group.configChanged.remediation": "Send your message again.",
  "chat.error.group.configInvalid.title": "The model gateway configuration is invalid",
  "chat.error.group.configInvalid.message":
    "Keiko cannot use the configured model gateway settings.",
  "chat.error.group.configInvalid.remediation":
    "Ask the person who runs the model gateway to correct the configuration in Settings > Models.",
  "chat.error.group.modelUnavailable.title": "This model is not available",
  "chat.error.group.modelUnavailable.message": "The model gateway does not know the chosen model.",
  "chat.error.group.modelUnavailable.remediation": "Choose another model in the model picker.",
  "chat.error.group.noModel.title": "No model is set up",
  "chat.error.group.noModel.message": "Keiko has no model to answer with.",
  "chat.error.group.noModel.remediation": "Set one up in Settings > Models.",
  "chat.error.group.tooLarge.title": "The request is too large",
  "chat.error.group.tooLarge.remediation":
    "Reduce the selected scope or remove large attachments, then send it again.",
  "chat.error.group.unsupported.title": "That cannot be used here",
  "chat.error.group.unsupported.remediation":
    "Remove the attachment, or choose another model or option.",
  "chat.error.group.invalidPath.title": "The folder or file cannot be used",
  "chat.error.group.invalidPath.remediation": "Choose another folder or file in Files.",
  "chat.error.group.reload.title": "Something changed — reload",
  "chat.error.group.reload.message":
    "The chat, the project or a selection changed while you were working.",
  "chat.error.group.reload.remediation": "Reload the chat view and send your message again.",
  "chat.error.group.chatClosed.title": "This chat is in the trash",
  "chat.error.group.chatClosed.message": "A chat in the trash cannot receive messages.",
  "chat.error.group.chatClosed.remediation": "Restore the chat or open another one.",
  "chat.error.group.regenerateRefused.title": "This answer cannot be regenerated",
  "chat.error.group.regenerateRefused.message":
    "Regenerating is not possible while a folder, a Knowledge Pod, Jira or Git changes are connected.",
  "chat.error.group.regenerateRefused.remediation": "Send the question again as a new message.",
  "chat.error.group.other.title": "That did not work",
  "chat.error.group.other.remediation":
    "Try again. If it keeps happening, give the Support ID to whoever runs Keiko.",
} as const;

export type OwnErrorTextKey = keyof typeof ERROR_TEXT_EN_MESSAGES;
