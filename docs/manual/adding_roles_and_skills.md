# Adding roles and skills

Short guides for the recommended way to add a role, add a skill and choose which roles use it. You can follow the steps
yourself or [ask the front desk](#ask-the-front-desk-to-do-it) to have them done. No step needs a restart.

A role is who does the work: its instructions, tools and skills. A skill is know-how that any role can load when it
needs it. Add a role when a kind of work needs its own instructions or tools. Add a skill when an existing role only
needs to know how to do something.

## Add a role

1. **Choose a name.** Use lowercase letters, digits and hyphens, starting with a letter, such as `reviewer`.
2. **Write short instructions.** Say what the role is for and what it must deliver. Leave out how jobs work: every agent
   already gets that.
3. **Choose the fewest tools that do the work.**

   | Tool | Lets the agent |
   | --- | --- |
   | `read` | Read files. |
   | `write`, `edit` | Create and change files. |
   | `bash` | Run any command the service account can run, `bob` included. |
   | `mail` | Read, sort, draft and send mail in the [mail accounts](email.md). |

4. **Create the role.** Leave the model, thinking level and workspace at their defaults unless you need others.
   - On the web, open **Roles**, select **+ New role**, fill in the form and select **Create**. Write one tool and one
     skill per line.
   - At the command line:

     ```
     bob roles create reviewer --tool read --tool bash \
       --instructions "You are reviewer. You review changes and report what is wrong, with the file and line."
     ```

5. **Check it.** `bob roles show reviewer` prints the role as The Intern holds it.
6. **Try it on a small job.**

   ```
   bob jobs create "Review the last commit in /srv/website." --role reviewer
   ```

To improve the instructions later, open the role on the Roles page and select **Edit**. The change reaches the role's
agents from their next model request. [Roles](roles_and_agents.md#the-roles-name-tables) describes every setting.

## Add a skill

Keep your team's skills in one folder and add that folder once. The Intern then finds every skill you put in it.

1. **Find or make the skills folder.** `bob skills paths` lists the folders The Intern already searches. If your team
   has none yet, make one as the account The Intern runs as, and add it:

   ```
   mkdir -m 700 ~/intern-skills
   bob skills add-path ~/intern-skills
   ```

   Only that account may have access to the folder, which is what `700` sets. On the web, add the folder's absolute path
   under **Skill search paths** on the Roles page.
2. **Make a folder for the skill** inside it, with the skill's name: lowercase letters, digits and hyphens.
3. **Write `SKILL.md`** in that folder. The description is all an agent sees before it loads the skill, so say what the
   skill does and when to use it.

   ```
   ---
   name: release-notes
   description: "Write the release notes of a version. Use it when a job asks for release notes or a changelog."
   ---

   # Release notes

   1. List the changes since the last tag with `git log`.
   2. Group them under Added, Changed and Fixed.
   ```

   Put scripts and longer reference files beside `SKILL.md` and name them in it. To use a skill someone else wrote, copy
   its whole folder here, and read it first: an agent follows what it says.
4. **Install what the skill needs.** If it runs a program, the service must find the program on its `PATH`. See
   [Which directories the service uses](installing.md#which-directories-the-service-uses).
5. **Check it.** `bob skills list --role bob` lists `release-notes`. A `left out:` line says what is wrong with a skill
   that can't be used.

No agent uses the new skill yet. Enable it for a role next.

A skill that only matters in one workspace can go in `<workspace>/.pi/skills` instead. It is then always enabled for
the agents that work there. [Where skills come from](skills_and_instructions.md#where-skills-come-from) gives the rules.

## Choose the skills of a role

1. **See what the role has.** `bob skills list --role reviewer` marks the enabled skills `enabled`.
2. **Enable or disable a skill.**
   - On the web, open the role on the Roles page, select **Skills** and check or clear the skill's box.
   - At the command line:

     ```
     bob skills enable release-notes --role reviewer
     bob skills disable release-notes --role reviewer
     ```

   Use these rather than `bob roles change --skill`, which replaces the role's whole list.
3. **Check the role's tools.** A skill gives no tools. One that runs commands needs a role with `bash`. Add a tool on
   the role's page: select **Edit**, add it on a line of its own under **Tools**, and select **Save**.

The change reaches agents seated afterwards. To give the skill to an agent that is already working, run
`bob skills enable release-notes --conversation <id>`.

Enabling a skill is guidance, not a lock. A role without the skill isn't told about it, but a role with `bash` can still
run the same programs.

## Ask the front desk to do it

Tell the [front desk](front_desk.md) what you want, in your own words:

- "Add a role called researcher that finds information online and lists its sources."
- "Make a skill for writing our release notes and give it to reviewer."
- "Give bob the release-notes skill."

The front desk asks for what is missing and creates a job. An agent then follows the guides on this page, checks the
result and says in the job's answer what it set up. The answer shows in the front desk's conversation.
