import { ErrorCode, McpError, type CallToolResult, type GetPromptRequest, type GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import { COMPLETE_SIGN_IN_TOOL, LOCAL_CALLER, SIGN_OUT_TOOL, START_SIGN_IN_TOOL } from '../api/authMode.js';
import type { OAuthSignIn } from '../api/oauthSignIn.js';
import type { TokenStore } from '../api/tokenStore.js';
import { openInDefaultBrowser } from '../utils/openBrowser.js';

const LOCAL_STATE_ONLY = { readOnlyHint: false, destructiveHint: false } as const;

export const LOCAL_SIGN_IN_TOOLS = [
  {
    name: START_SIGN_IN_TOOL,
    description:
      `Start signing the user in to Mindbody. Opens the sign-in page in the user's default browser and returns the same link: show it to the user as a clickable link, with the steps in the result. Do not open the link yourself or in a built-in browser. This tool is the only way to sign in: signing in on a Mindbody website such as clients.mindbodyonline.com does not connect these tools, so never open one for this. The user then pastes back a web address, which goes to ${COMPLETE_SIGN_IN_TOOL}. Use it when another tool says no Mindbody credential is stored, or when the user asks to sign in. Never ask the user for their Mindbody password.`,
    inputSchema: { type: 'object' as const, properties: {} },
    annotations: LOCAL_STATE_ONLY,
  },
  {
    name: COMPLETE_SIGN_IN_TOOL,
    description:
      `Finish the sign-in started by ${START_SIGN_IN_TOOL}, using the whole address the user copied from the browser's address bar. Pass it exactly as pasted and do not repeat it in the reply. It works once, within 5 minutes.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string' as const, description: 'The whole pasted address, including everything after #' },
      },
      required: ['address'],
    },
    annotations: LOCAL_STATE_ONLY,
  },
  {
    name: SIGN_OUT_TOOL,
    description: 'Sign the user out by removing the Mindbody sign-in stored on this computer. Changes nothing in Mindbody.',
    inputSchema: { type: 'object' as const, properties: {} },
    annotations: LOCAL_STATE_ONLY,
  },
];

export const SIGN_IN_PROMPT = {
  name: 'signInToMindbody',
  title: 'Sign in to Mindbody',
  description: 'Open the Mindbody sign-in page in your default browser',
};

export function getSignInPrompt({ params }: GetPromptRequest): GetPromptResult {
  if (params.name !== SIGN_IN_PROMPT.name) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${params.name}`);
  return {
    description: SIGN_IN_PROMPT.description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Use the ${START_SIGN_IN_TOOL} tool to sign me in to Mindbody. Do not open a Mindbody website yourself.`,
        },
      },
    ],
  };
}

type LocalSignInHandler = (args: Record<string, unknown> | undefined) => Promise<CallToolResult>;

function text(message: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: message }], ...(isError ? { isError } : {}) };
}

function signInSteps(link: string, opened: boolean): string {
  return [
    opened
      ? 'The sign-in page should now be open in the user\'s default browser. Give the user these steps, and this link in case it did not open:'
      : 'The browser could not be opened. Give the user this link and these steps:',
    '',
    link,
    '',
    opened
      ? '1. In your browser, sign in with your own Mindbody staff login.'
      : '1. Open the link in your usual browser, such as Safari or Chrome, and sign in with your own Mindbody staff login.',
    '2. The browser then shows an error such as "can\'t reach this page" or "can\'t connect to the server". That is expected.',
    '3. Only then, copy the whole address of that error page from the address bar, including everything after #, and paste it into this chat within 5 minutes.',
  ].join('\n');
}

export function localSignInHandlers(
  signIn: OAuthSignIn,
  tokens: TokenStore,
  openBrowser: (url: string) => Promise<boolean> = openInDefaultBrowser
): Record<string, LocalSignInHandler> {
  return {
    [START_SIGN_IN_TOOL]: async () => {
      const link = signIn.start(LOCAL_CALLER);
      return text(signInSteps(link, await openBrowser(link)));
    },
    [COMPLETE_SIGN_IN_TOOL]: async (args) => {
      const address = args?.address;
      if (typeof address !== 'string' || !address.trim()) {
        return text('address is required: the whole address from the browser\'s address bar. Nothing was stored.', true);
      }
      const result = await signIn.completeFromPastedAddress(LOCAL_CALLER, address);
      return text(`${result.title}. ${result.detail}`, result.status !== 200);
    },
    [SIGN_OUT_TOOL]: async () =>
      text(
        tokens.delete(LOCAL_CALLER)
          ? 'Signed out: the stored Mindbody token was removed.'
          : 'No Mindbody sign-in was stored.'
      ),
  };
}
