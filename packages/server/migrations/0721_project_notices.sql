-- Project metadata changes must reach every open tab, including empty project creation and deletion.
CREATE TRIGGER notice_projects AFTER INSERT OR UPDATE OF name OR DELETE ON pim_app.projects
	FOR EACH ROW EXECUTE FUNCTION pim_app.notify_notice('projects', 'id');
