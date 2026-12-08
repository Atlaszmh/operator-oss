import type { Metadata } from "next";
import Floor from "./Floor";

export const metadata: Metadata = { title: "The Floor — Operator" };

export default function Page() {
  return <Floor />;
}
