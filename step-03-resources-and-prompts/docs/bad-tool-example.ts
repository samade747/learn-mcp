// A deliberately badly designed version of list_notes, kept here only to
// compare against the real tool in src/index.ts. Never imported or registered.
import { z } from "zod";

export const badListNotes = {
  name: "do_thing",
  config: {
    // No title, no description: the model has nothing to go on except the
    // name, and "do_thing" tells it nothing about notes at all.
    inputSchema: z.object({
      // "data" accepts literally anything, so the model can pass whatever
      // shape it guesses, and a wrong guess only fails deep inside the
      // handler instead of at the schema boundary.
      data: z.any().optional(),
    }),
    // No outputSchema and no annotations: the host can't tell if this is
    // safe to call without confirmation, and the model gets back only
    // whatever shape the handler happens to return that day.
  },
};
