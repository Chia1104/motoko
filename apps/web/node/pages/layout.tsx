import "@chia1104/motoko-web-shared/styles";
import type { ReactNode } from "react";

export default function Layout({ children }: { readonly children: ReactNode }) {
  return <>{children}</>;
}
