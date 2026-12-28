/** A voice call about the open page, with a Sarvam Voice Agent. No keys to press while it lasts. */
const SDK = "https://cdn.jsdelivr.net/npm/@sarvam/voice-agents-sdk@0.0.42/dist/browser.js/+esm";
const LONGEST = 180; // seconds
const LONGEST_PAGE = 5000; // characters of the page that the agent is given

/** Start a call. Returns a function that ends it. `onEnd` runs once, however the call ends. */
export async function call(agent, { page, part, language, explorer, explorer_id, explorer_capability }, { onConnect, onWords, onEnd }) {
  const { ConversationAgent, BrowserAudioInterface, InteractionType, AgentState } = await import(SDK);
  // A translated page starts with its terms in the student's language. The agent's instruction says "Speak {{language}}".
  const speech = page.startsWith("Terms in ") ? `${language}, with the ${language} terms listed at the start of the page,` : language;
  let over = false;
  let timer = null;
  const finish = async (problem) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    onEnd(problem);
    await conversation.stop().catch(() => {});
  };
  const conversation = new ConversationAgent({
    apiKey: "", // the server adds it
    baseUrl: `${location.origin}/api/talk/`,
    config: {
      ...agent,
      user_identifier: "student",
      user_identifier_type: "custom",
      interaction_type: InteractionType.CALL,
      input_sample_rate: 16000,
      output_sample_rate: 16000,
      initial_language_name: language,
      agent_variables: {
        page: page.slice(0, LONGEST_PAGE),
        part: part.slice(0, 1500),
        language: speech,
        ...(explorer ? { explorer, explorer_id, explorer_capability } : {}),
      },
    },
    audioInterface: new BrowserAudioInterface(),
    stateCallback: (state) => {
      if (!over && [AgentState.CONNECTED, AgentState.LISTENING, AgentState.SPEAKING].includes(state)) onConnect();
    },
    transcriptCallback: async ({ role, content }) => over || onWords(String(role).toLowerCase() === "user", content),
    endCallback: async () => finish(),
  });
  try {
    await conversation.start();
    if (!(await conversation.waitForConnect(12))) throw new Error("The call did not connect.");
  } catch (error) {
    await finish(error);
    return () => {};
  }
  if (!over) timer = setTimeout(finish, LONGEST * 1000);
  return () => finish();
}

/** Same call path, with explorer variables for the diagram voice tool. */
export function startExplorerCall(agent, words, handlers) {
  return call(agent, words, { onWords() {}, ...handlers });
}
