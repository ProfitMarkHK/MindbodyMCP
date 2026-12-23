# Install in Claude Desktop on a Mac (read-only)

This lets Claude Desktop look things up in Mindbody using your own Mindbody staff login. It can read, but it cannot book, cancel, sell or change anything.

An administrator does [Part 1](#part-1-administrator). The person using the Mac does [Part 2](#part-2-on-your-mac), which needs no Terminal.

## Part 1: administrator

1. **Create a separate 1Password vault** holding one item with only these four values: the API key, the site ID, and the client ID and client secret of the production Web OAuth client for local use. Register that client's redirect as exactly `https://127.0.0.1:8787/callback`. Do not share the main production vault: it also holds the shared source login. A separate Mindbody API key for each person lets you withdraw one without affecting the others.
2. **Share that vault** with the person, view only.
3. **Build the extension** from a checkout of this repository, after `bun install`:

   ```bash
   bun run build:extension
   ```

   It writes `build/mindbody-read-only-<version>.mcpb`. The file holds no credentials.
4. **Send the person** the `.mcpb` file and Part 2 of this page.

**To send an update:** raise `version` in `package.json`, build again and send the new file.

**When someone leaves:** deactivate their Mindbody staff login, deactivate their API key, and remove them from the vault. Signing out on the Mac only deletes the sign-in stored there. They have seen the OAuth client secret, so replace that client if you need to be certain; doing so signs out everyone who uses it.

## Part 2: on your Mac

You need Claude Desktop, 1Password, your Mindbody staff login, and the `.mcpb` file from your administrator.

**1. Install.** Double-click the `.mcpb` file. Claude Desktop opens and shows "Mindbody (read-only)". A red warning says the extension gets access to everything on your computer and that its developer is not verified. Claude shows this for extensions from outside its own directory; continue only if the file came from your administrator. Click **Install**. If double-clicking does nothing, open **Claude > Settings > Extensions** and drag the file into that window.

**2. Fill in the form.** Claude Desktop asks for four values. Copy each one from the 1Password item your administrator shared: the API key, the site ID, the OAuth client ID and the OAuth client secret. Save, and check that the extension is switched on.

**3. Sign in.** Start a new chat and send exactly this:

> Use the startMindbodySignIn tool to sign me in to Mindbody.

From version 2.0.4 the extension also offers this message as a ready-made prompt, **Sign in to Mindbody**. Look for it under the **+** button next to the message box.

Allow the tool if Claude asks. The Mindbody sign-in page opens in your usual browser. If it does not, copy the link from the chat into Safari or Chrome; do not use Claude's built-in browser. Sign in with your own Mindbody staff login.

The browser then shows an error such as "can't reach this page". **That is expected.** Wait for it, then click the address bar and check that the address starts with `https://127.0.0.1:8787/callback#`. Copy the whole address and paste it into the same chat within 5 minutes. Claude should say the sign-in is complete.

**You may not see a sign-in page.** If that browser is already signed in to Mindbody, Mindbody reuses that session and goes straight to the error page. That is fine if the session is yours: copy the address as above. If someone else may have signed in to Mindbody in that browser, do not paste the address. Instead:

1. In the same browser, go to `https://clients.mindbodyonline.com`, open your business if asked, and sign out from the account menu.
2. Ask Claude for a new sign-in link. The sign-in page should now appear.
3. If it still does not, copy the link from the chat into a private window (**File > New Private Window** in Safari, **File > New Incognito Window** in Chrome). A private window does not use the existing session, so Mindbody asks you to sign in. Copy the final address from that window.

Never type your Mindbody password into the chat, and do not send the copied address to anyone else.

**4. Check that it works.** Ask Claude:

- "Use Mindbody to tell me which staff member I'm signed in as." It should name you. Claude may not know your name or which member of staff you are unless the contact email on your Mindbody staff record matches the email you sign in with.
- "Find the Mindbody client called …", with a client you know.

You do not need to start anything after this. Claude Desktop starts the extension itself, and the sign-in renews itself. If it ever lapses, Claude says so; sign in again as in step 3.

### Later on

- **Update:** double-click the new `.mcpb` file your administrator sends and click **Upgrade**. Your four values and your sign-in are kept.
- **Sign out:** ask Claude to sign you out of Mindbody. This removes the sign-in from this Mac only, so tell your administrator if you are leaving or your Mac is lost.
- **Remove it:** sign out first, then uninstall it in **Claude > Settings > Extensions**.

### If something goes wrong

| What you see | What to do |
|---|---|
| Claude says no Mindbody sign-in is stored | Sign in as in step 3 |
| Claude opens a Mindbody website, such as `clients.mindbodyonline.com`, in its own browser | Close that page. Signing in there does not connect the extension. Send the exact message in step 3 |
| Claude says the pasted address is not the registered redirect | You copied the address too early. Ask for a new link, finish signing in, and copy the address that starts with `https://127.0.0.1:8787/callback#` |
| The sign-in link is invalid or expired, or the address carries no sign-in result | Ask for a new link, and copy the whole address, including everything after `#` |
| The browser goes straight to the error page without asking you to sign in | That browser is already signed in to Mindbody. See "You may not see a sign-in page" in step 3 |
| The Mindbody page shows an error before you can sign in | Check the client ID and site ID in the extension's settings against 1Password |
| Sign-in works but lookups fail | Check the API key in the extension's settings against 1Password |
| The extension will not start | Check that all four values are filled in, then quit Claude with **Cmd+Q** and reopen it |
| Anything else | Tell your administrator what you asked and what Claude said. Extension logs are in `~/Library/Logs/Claude`; they can contain client details, so send them privately |
