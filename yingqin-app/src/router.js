import { createRouter, createWebHashHistory } from 'vue-router'
import AuthView from './views/AuthView.vue'; import HomeView from './views/HomeView.vue'
import { AlbumsView, AlbumDetailView, PhotosView } from './views/AlbumViews.vue'
import { MembersView, MemberDetailView, GraphView } from './views/PeopleViews.vue'
import { MapView, CapsulesView, ArchiveView, StoriesView, StoryDetailView, TimelineView, AnniversariesView, HeirloomsView, MemoryHubView } from './views/MemoryViews.vue'
import { AiCenterView, InterviewView, AiToolView } from './views/AiViews.vue'
import { SearchView, NotificationsView, TrashView, ProfileView, SettingsView, AboutView, FamilySpaceView, FavoritesView } from './views/SystemViews.vue'
const r=(path,component,name)=>({path,component,name})
export const routes=[
 r('/login',AuthView,'login'),r('/',HomeView,'home'),
 r('/albums',AlbumsView,'albums'),r('/albums/:id',AlbumDetailView,'album'),r('/photos',PhotosView,'photos'),r('/favorites',FavoritesView,'favorites'),
 r('/members',MembersView,'members'),r('/members/:id',MemberDetailView,'member'),r('/graph',GraphView,'graph'),
 r('/memory',MemoryHubView,'memory'),r('/map',MapView,'map'),r('/capsules',CapsulesView,'capsules'),r('/archive',ArchiveView,'archive'),
 r('/stories',StoriesView,'stories'),r('/stories/:id',StoryDetailView,'story'),r('/timeline',TimelineView,'timeline'),
 r('/anniversaries',AnniversariesView,'anniversaries'),r('/heirlooms',HeirloomsView,'heirlooms'),
 r('/ai',AiCenterView,'ai'),r('/ai/interview',InterviewView,'interview'),r('/ai/:tool',AiToolView,'ai-tool'),
 r('/search',SearchView,'search'),r('/notifications',NotificationsView,'notifications'),r('/trash',TrashView,'trash'),
 r('/me',ProfileView,'me'),r('/settings',SettingsView,'settings'),r('/about',AboutView,'about'),r('/family-space',FamilySpaceView,'family-space'),
 {path:'/:pathMatch(.*)*',redirect:'/'}]
export default createRouter({history:createWebHashHistory(),routes,scrollBehavior:()=>({top:0})})
