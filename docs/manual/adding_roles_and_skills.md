# Adding roles and skills

Add a role when work needs its own instructions or tools. Add a skill when a role only needs to know how to do
something. No step needs a restart.

## Add a role

1. On the web, open **Roles**, select **+ New role**, fill in the form and select **Create**. Or run:

   ```
   bob roles create reviewer --tool read --tool bash \
     --instructions "You are reviewer. You review changes and report what is wrong, with the file and line."
   ```

   - **Name:** lowercase letters, digits and hyphens, starting with a letter.
   - **Instructions:** what the role is for and what it delivers.
   - **Tools:** only those it needs, from `read`, `write`, `edit`, `bash` (runs any command) and `mail`.

2. Try it:

   ```
   bob jobs create "Review the last commit in /srv/website." --role reviewer
   ```

To change it later, open the role and select **Edit**. [Roles](roles_and_agents.md#the-roles-name-tables) describes
every setting.

## Add a skill

1. Run `bob skills paths` to find your team's skills folder. If there is none, create it once, as the account The Intern
   runs as:

   ```
   mkdir -m 700 ~/intern-skills
   bob skills add-path ~/intern-skills
   ```

2. In it, create `release-notes/SKILL.md`. The description tells agents when to load the skill:

   ```
   ---
   name: release-notes
   description: "Write the release notes of a version. Use it when a job asks for release notes."
   ---

   1. List the changes since the last tag with `git log`.
   2. Group them under Added, Changed and Fixed.
   ```

   To use someone else's skill, read it first, then copy its whole folder here.

3. Run `bob skills list --role bob` to check that it is listed. A `left out:` line says what is wrong.
4. [Enable it for a role](#choose-the-skills-of-a-role).

[Where skills come from](skills_and_instructions.md#where-skills-come-from) gives the rules.

## Choose the skills of a role

On the web, open the role, select **Skills** and check or clear the skill's box. Or run:

```
bob skills enable release-notes --role reviewer
bob skills disable release-notes --role reviewer
```

- The change reaches agents seated afterwards. For one already working, use `--conversation <id>` instead of `--role`.
- A skill gives no tools: one that runs commands needs a role with `bash`.

## Ask the front desk to do it

Tell the [front desk](front_desk.md) what you want, for example "Make a skill for writing our release notes and give it
to reviewer." It asks for what is missing and creates a job that sets it up.
