// MCP tools for reading and writing files in an agent session's own project
// (#1570), over the control socket's `files.*` ops. Paths are relative to the
// session's working directory (its worktree, for a worktree session). Dotenv
// files (.env, .env.*) are refused at session scope; .env.example and
// .env.sample are allowed.
const projectIdProp = {
  type: "string",
  description:
    "The project. Omit it to use your own session's project; required on a full-scope connection with no own session.",
};
const pathProp = (what) => ({
  type: "string",
  description: `${what}, relative to your session's working directory.`,
});

export const readProjectFile = {
  name: "read_project_file",
  description:
    "Read one UTF-8 text file (up to 1 MiB) in your own project: {path, content, size, mtimeMs}. " +
    "Pass mtimeMs back to write_project_file as expectedMtimeMs to refuse a write over a change. " +
    "Dotenv files (.env, .env.*) are refused; .env.example and .env.sample are allowed.",
  inputSchema: {
    type: "object",
    required: ["path"],
    properties: { projectId: projectIdProp, path: pathProp("The file") },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.projectFiles("read", { projectId: args?.projectId, path: args?.path }),
    );
  },
};

export const writeProjectFile = {
  name: "write_project_file",
  description:
    "Write one UTF-8 text file (up to 1 MiB) in your own project, replacing its content. The file " +
    "must exist unless create is true (then it must not). expectedMtimeMs (from read_project_file) " +
    "refuses the write if the file changed since. Dotenv files (.env, .env.*) are refused.",
  inputSchema: {
    type: "object",
    required: ["path", "content"],
    properties: {
      projectId: projectIdProp,
      path: pathProp("The file"),
      content: { type: "string", description: "The whole new content." },
      create: { type: "boolean", description: "Create a new file instead of replacing one." },
      expectedMtimeMs: { type: "number", description: "Refuse if the file's mtime differs." },
    },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.projectFiles("write", {
        projectId: args?.projectId,
        path: args?.path,
        content: args?.content,
        create: args?.create,
        expectedMtimeMs: args?.expectedMtimeMs,
      }),
    );
  },
};

export const listProjectFiles = {
  name: "list_project_files",
  description:
    "List one directory of your own project (omit path for the top level): {path, entries: " +
    "[{name, kind, size}], truncated}.",
  inputSchema: {
    type: "object",
    properties: { projectId: projectIdProp, path: pathProp("The directory") },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.projectFiles("list", { projectId: args?.projectId, path: args?.path }),
    );
  },
};

export const searchProjectFiles = {
  name: "search_project_files",
  description:
    "Fuzzy-search your own project's file names (not contents), best matches first — the " +
    "file editor's quick-open.",
  inputSchema: {
    type: "object",
    required: ["query"],
    properties: {
      projectId: projectIdProp,
      query: { type: "string", description: "Part of a file name or path (max 200 chars)." },
    },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.projectFiles("search", { projectId: args?.projectId, query: args?.query }),
    );
  },
};

/** The four, in the order tools.mjs's TOOLS lists them. */
export const FILE_TOOLS = [readProjectFile, writeProjectFile, listProjectFiles, searchProjectFiles];
