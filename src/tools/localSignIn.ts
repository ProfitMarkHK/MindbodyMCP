import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { COMPLETE_SIGN_IN_TOOL, LOCAL_CALLER, SIGN_OUT_TOOL, START_SIGN_IN_TOOL } from '../api/authMode.js';
import type { OAuthSignIn } from '../api/oauthSignIn.js';
import type { TokenStore } from '../api/tokenStore.js';

const LOCAL_STATE_ONLY = { readOnlyHint: false, destructiveHint: false } as const;

export const LOCAL_SIGN_IN_TOOLS = [
  {
    name: START_SIGN_IN_TOOL,
    description:
      `Start signing the user in to Mindbody. Returns a sign-in link: show it to the user as a clickable link, with the steps in the result. The user then pastes back a web address, which goes to ${COMPLETE_SIGN_IN_TOOL}. Use it when another tool says no Mindbody credential is stored, or when the user asks to sign in. Never ask the user for their Mindbody password.`,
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

type LocalSignInHandler = (args: Record<string, unknown> | undefined) => Promise<CallToolResult>;

function text(message: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: message }], ...(isError ? { isError } : {}) };
}

function signInSteps(link: string): string {
  return [
    'Give the user this link and these steps:',
    '',
    link,
    '',
    '1. Open the link and sign in with your own Mindbody staff login.',
    '2. The browser then shows an error such as "can\'t reach this page" or "can\'t connect to the server". That is expected.',
    '3. Copy the whole address from the address bar, including everything after #, and paste it into this chat within 5 minutes.',
  ].join('\n');
}

export function localSignInHandlers(signIn: OAuthSignIn, tokens: TokenStore): Record<string, LocalSignInHandler> {
  return {
    [START_SIGN_IN_TOOL]: async () => text(signInSteps(signIn.start(LOCAL_CALLER))),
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
