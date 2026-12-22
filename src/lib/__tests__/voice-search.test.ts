import { describe,it,expect } from 'vitest'
import { parseVoiceCommand,voiceScore } from '../voice-search'
import { normalizePhone } from '../phone'
describe('voice + phone',()=>{
 it('parses Egyptian quantity and dozen',()=>{expect(parseVoiceCommand('ضيف اتنين شراب أطفال')).toMatchObject({quantity:2,query:'شراب أطفال'});expect(parseVoiceCommand('دستة شراب أطفال').unit).toBe('dozen')})
 it('scores synonyms',()=>expect(voiceScore('شراب اطفال سولو','باك شرابات أطفال Solo')).toBeGreaterThan(.5))
 it('normalizes Egyptian phone',()=>expect(normalizePhone('+20 101 234 5678')).toBe('01012345678'))
})
