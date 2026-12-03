-- Moving a folder into another, or out to the top level, must reach every open tab like renaming one (0721).
DROP TRIGGER notice_projects ON pim_app.projects;
CREATE TRIGGER notice_projects AFTER INSERT OR UPDATE OF name, parent_id OR DELETE ON pim_app.projects
	FOR EACH ROW EXECUTE FUNCTION pim_app.notify_notice('projects', 'id');
