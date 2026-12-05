// The words as a voice should say them, rather than as they were written.
//
// This sits in main and is imported by both sides on purpose. Two things now read replies out loud --
// the Windows voices in the window, and vox as a child process of the host -- and markdown the model
// slipped in has to come out before either of them sees it. One function behind both, so a voice never
// says "asterisk asterisk" because the stripping was only taught to the other one.

/** Markdown the model slipped in anyway, taken back out before the voice reads it. */
export function speakable({ text }: { text: string }): string {
	return text
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`([^`]*)`/g, '$1')
		.replace(/\*\*([^*]*)\*\*/g, '$1')
		.replace(/\*([^*]*)\*/g, '$1')
		.replace(/^#{1,6}\s*/gm, '')
		.replace(/^[-*]\s+/gm, '')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.trim()
}
