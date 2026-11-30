import type { SignInProps } from "../src/props.ts";

function PasteForm() {
  return (
    <form method="post" action="/auth/complete" className="motoko-signin__paste">
      <label htmlFor="callback">The address your browser ended on</label>
      <input id="callback" name="url" type="url" required placeholder="http://127.0.0.1:1455/auth/callback?code=…" />
      <button type="submit" className="motoko-chat__button">
        Finish signing in
      </button>
    </form>
  );
}

export default function SignIn({ error, loopback }: SignInProps) {
  return (
    <main className="motoko-signin">
      <section>
        <h1>Motoko on Node</h1>
        <p>
          Sign in with ChatGPT to chat. Replies run on your own ChatGPT plan, and the server keeps your chats in
          Postgres.
        </p>
        {error !== null && (
          <p className="motoko-chat__error" role="alert">
            {error}
          </p>
        )}
        {/* A full page load, not the router's: the browser goes on to OpenAI. */}
        <a href="/auth/chatgpt" className="motoko-chat__button">
          Sign in with ChatGPT
        </a>
        {loopback ? (
          <details>
            <summary>Is the server on another machine?</summary>
            <p className="motoko-chat__muted">
              ChatGPT sends your browser back to 127.0.0.1, which is this machine. If that page does not load, copy its
              address and paste it here.
            </p>
            <PasteForm />
          </details>
        ) : (
          <>
            <p className="motoko-chat__muted">
              This server runs on another machine, and ChatGPT sends your browser back to 127.0.0.1, so that page will
              not load. Copy its address and paste it here.
            </p>
            <PasteForm />
          </>
        )}
      </section>
    </main>
  );
}
