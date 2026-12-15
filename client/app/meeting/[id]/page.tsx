import MeetingRoom from "./meeting-room";

export const instant = false;

export default async function MeetingPage(
  props: PageProps<"/meeting/[id]">,
) {
  const { id } = await props.params;

  return <MeetingRoom id={id} />;
}
