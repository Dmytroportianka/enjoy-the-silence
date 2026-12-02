import { greet } from "./appLogic";

export default function App() {
  return (
    <main>
      <h1>{greet("world")}</h1>
    </main>
  );
}
