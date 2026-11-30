// What the pages' loaders hand their components, apart from the loaders' server code: the pages are checked as a
// browser sees them, and the server's modules need Node's types.

export interface HomeProps {
  readonly account: { readonly email: string | null; readonly name: string | null };
}

export interface SignInProps {
  readonly error: string | null;
  /** Whether the page was opened on this machine, where OpenAI's redirect to 127.0.0.1 reaches the server. */
  readonly loopback: boolean;
}
