import { COMMAND } from "./product.js";

export const SETUP_USAGE = `Usage: ${COMMAND} setup [FOLDER] [settings]

Writes a folder with the server and a Postgres that has a small app database in it,
and starts both with Docker. It asks for what you leave out. With --yes it asks
nothing and takes the defaults.

  --port PORT             of the server, on 127.0.0.1 (3920)
  --postgres-port PORT    of the Postgres, on 127.0.0.1 (the one after --port)
  --settings FILE         a JSON file with any of these, such as {"port": 3920}
  --yes                   ask nothing

For a Postgres you have: https://github.com/anbturki/pgorchard#use-it-with-your-own-postgres
`;

/** Also what a settings file can hold. */
export const SETTINGS = ["port", "postgres-port"] as const;
export type SettingName = (typeof SETTINGS)[number];
export const SWITCHES = ["yes", "help"] as const;
export type SwitchName = (typeof SWITCHES)[number];
